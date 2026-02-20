// ============================================
// IMPORT DES DÉPENDANCES
// ============================================
const { default: makeWASocket, DisconnectReason, useMultiFileAuthState, fetchLatestBaileysVersion, makeCacheableSignalKeyStore } = require('@whiskeysockets/baileys');
const { Boom } = require('@hapi/boom');
const P = require('pino');
const readline = require('readline');
const axios = require('axios');
const fs = require('fs');
const path = require('path');
const moment = require('moment');
const NodeCache = require('node-cache');

// ============================================
// CONFIGURATION
// ============================================

// Charger les variables d'environnement (optionnel - créez un fichier .env)
// Si vous n'avez pas de fichier .env, mettez votre clé directement ici
const MISTRAL_API_KEY = process.env.MISTRAL_API_KEY || 'LdHmWp1zphUfEVoJNq1GKhLqMQlirWjy';

// Logger config
const logger = P({ level: 'silent' });

// Interface pour lire l'entrée utilisateur
const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout
});

// Cache pour les métadonnées (5 minutes de TTL)
const contactCache = new NodeCache({ stdTTL: 300 });
const groupCache = new NodeCache({ stdTTL: 300 });

// ============================================
// SYSTÈME D'ARCHIVAGE
// ============================================

// Créer les dossiers d'archives
const ARCHIVE_DIR = path.join(__dirname, 'archives');
const AUDIO_DIR = path.join(ARCHIVE_DIR, 'audios');
const IMAGES_DIR = path.join(ARCHIVE_DIR, 'images');
const DOCS_DIR = path.join(ARCHIVE_DIR, 'documents');
const VIEWONCE_DIR = path.join(ARCHIVE_DIR, 'viewonce');
const METADATA_DIR = path.join(ARCHIVE_DIR, '_metadata');

[ARCHIVE_DIR, AUDIO_DIR, IMAGES_DIR, DOCS_DIR, VIEWONCE_DIR, METADATA_DIR].forEach(dir => {
    if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
        console.log(`📁 Dossier créé: ${dir}`);
    }
});

/**
 * Sauvegarde un message texte
 */
async function archiveTextMessage(senderJid, senderName, messageContent, timestamp) {
    try {
        const senderNumber = senderJid.split('@')[0];
        const filePath = path.join(ARCHIVE_DIR, `${senderNumber}.txt`);
        const dateStr = moment(timestamp).format('YYYY-MM-DD HH:mm:ss');
        const logLine = `[${dateStr}] ${senderName || senderNumber}: ${messageContent}\n`;
        fs.appendFileSync(filePath, logLine, 'utf8');
    } catch (error) {
        console.error('❌ Erreur archivage texte:', error.message);
    }
}

/**
 * Sauvegarde un fichier média
 */
async function archiveMediaFile(senderJid, mediaType, fileName, mediaBuffer, timestamp) {
    try {
        const senderNumber = senderJid.split('@')[0];

        // Choisir le dossier selon le type
        let targetDir;
        if (mediaType.includes('viewonce')) {
            targetDir = VIEWONCE_DIR;
        } else if (mediaType === 'image') {
            targetDir = IMAGES_DIR;
        } else if (mediaType === 'audio') {
            targetDir = AUDIO_DIR;
        } else {
            targetDir = DOCS_DIR;
        }

        // Créer sous-dossier par expéditeur
        const senderDir = path.join(targetDir, senderNumber);
        if (!fs.existsSync(senderDir)) {
            fs.mkdirSync(senderDir, { recursive: true });
        }

        // Sauvegarder le fichier
        const filePath = path.join(senderDir, fileName);
        fs.writeFileSync(filePath, mediaBuffer);

        // Ajouter au log texte
        const textLogPath = path.join(ARCHIVE_DIR, `${senderNumber}.txt`);
        const dateStr = moment(timestamp).format('YYYY-MM-DD HH:mm:ss');
        const logLine = `[${dateStr}] [${mediaType.toUpperCase()}] Fichier: ${fileName}\n`;
        fs.appendFileSync(textLogPath, logLine, 'utf8');

        console.log(`📎 ${mediaType} archivé: ${fileName}`);
    } catch (error) {
        console.error(`❌ Erreur archivage ${mediaType}:`, error.message);
    }
}

// ============================================
// RÉCUPÉRATION DES MÉTADONNÉES
// ============================================

/**
 * Récupère les infos d'un contact
 */
async function getContactMetadata(sock, jid) {
    try {
        // Vérifier le cache
        const cached = contactCache.get(jid);
        if (cached) return cached;

        const senderNumber = jid.split('@')[0];
        const metadata = {
            jid: jid,
            number: senderNumber,
            pushName: null,
            status: null,
            profilePicture: null,
            businessProfile: null,
            presence: null,
            isInContacts: false,
            lastSeen: null
        };

        // Vérifier existence
        const [exists] = await sock.onWhatsApp(jid);
        if (!exists) return null;
        metadata.isInContacts = exists.isContact || false;

        // PushName
        try {
            const contact = await sock.getContact(jid);
            metadata.pushName = contact?.name || contact?.notify || null;
        } catch (e) { }

        // Statut
        try {
            const status = await sock.fetchStatus(jid);
            if (status) {
                metadata.status = status.status || null;
                metadata.statusSetAt = status.setAt ? new Date(status.setAt * 1000) : null;
            }
        } catch (e) { }

        // Photo
        try {
            metadata.profilePicture = await sock.profilePictureUrl(jid, 'image');
        } catch (e) { }

        // Business
        try {
            const business = await sock.fetchBusinessProfile(jid);
            if (business) {
                metadata.businessProfile = {
                    description: business.description || null,
                    categories: business.categories || [],
                    email: business.email || null,
                    websites: business.websites || [],
                    address: business.address || null
                };
            }
        } catch (e) { }

        // Sauvegarder en cache et sur disque
        contactCache.set(jid, metadata);

        // Sauvegarder en JSON
        const filePath = path.join(METADATA_DIR, `${senderNumber}.json`);
        fs.writeFileSync(filePath, JSON.stringify(metadata, null, 2), 'utf8');

        return metadata;
    } catch (error) {
        console.error('❌ Erreur métadonnées:', error.message);
        return null;
    }
}

/**
 * Récupère les infos d'un groupe
 */
async function getGroupMetadata(sock, groupJid) {
    try {
        // Vérifier le cache
        const cached = groupCache.get(groupJid);
        if (cached) return cached;

        const metadata = await sock.groupMetadata(groupJid);

        const groupInfo = {
            id: metadata.id,
            subject: metadata.subject,
            subjectOwner: metadata.subjectOwner || null,
            subjectTime: metadata.subjectTime ? new Date(metadata.subjectTime * 1000) : null,
            size: metadata.size,
            creation: metadata.creation ? new Date(metadata.creation * 1000) : null,
            owner: metadata.owner || null,
            desc: metadata.desc || null,
            descId: metadata.descId || null,
            participants: [],
            isCommunity: metadata.isCommunity || false,
            joinApprovalMode: metadata.joinApprovalMode || false
        };

        // Formater les participants
        for (const participant of metadata.participants) {
            groupInfo.participants.push({
                jid: participant.id,
                number: participant.id.split('@')[0],
                role: participant.type || 'member',
                admin: participant.admin || null
            });
        }

        // Photo du groupe
        try {
            groupInfo.profilePicture = await sock.profilePictureUrl(groupJid, 'image');
        } catch (e) { }

        // Sauvegarder
        groupCache.set(groupJid, groupInfo);

        const groupId = groupJid.split('@')[0];
        const filePath = path.join(METADATA_DIR, `group_${groupId}.json`);
        fs.writeFileSync(filePath, JSON.stringify(groupInfo, null, 2), 'utf8');

        return groupInfo;
    } catch (error) {
        console.error('❌ Erreur groupe:', error.message);
        return null;
    }
}

// ============================================
// IA MISTRAL
// ============================================

/**
 * Appel à l'API Mistral
 */
async function getMistralResponse(userMessage) {
    try {
        const response = await axios.post('https://api.mistral.ai/v1/chat/completions', {
            model: "mistral-tiny",
            messages: [
                { role: "system", content: "Tu es un assistant WhatsApp intelligent, utile et concis. Réponds poliment aux messages des utilisateurs." },
                { role: "user", content: userMessage }
            ],
            max_tokens: 500
        }, {
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${MISTRAL_API_KEY}`
            }
        });

        return response.data.choices[0].message.content;
    } catch (error) {
        console.error('❌ Erreur Mistral:', error.response?.data || error.message);
        return "Désolé, je rencontre une difficulté technique. Pouvez-vous répéter ?";
    }
}

// ============================================
// FONCTION PRINCIPALE
// ============================================

let isAiActive = true;

async function startBot(savedNumber = null) {
    console.log('\n🚀 Démarrage du bot WhatsApp...');
    console.log('='.repeat(50));

    // Charger la session
    const { state, saveCreds } = await useMultiFileAuthState('auth_info');
    const { version, isLatest } = await fetchLatestBaileysVersion();
    console.log(`📦 Baileys v${version.join('.')} (${isLatest ? 'dernière' : 'mise à jour dispo'})`);

    // Numéro de téléphone
    let phoneNumber = savedNumber;
    if (!state.creds.registered && !phoneNumber) {
        console.log('\n📞 Entrez votre numéro (ex: 237657933330)');
        phoneNumber = await new Promise((resolve) => {
            rl.question('Numéro: ', (num) => resolve(num.trim()));
        });
    }

    // Créer le socket
    const sock = makeWASocket({
        version,
        auth: {
            creds: state.creds,
            keys: makeCacheableSignalKeyStore(state.keys, logger),
        },
        printQRInTerminal: false,
        logger: logger,
        browser: ["Windows", "Chrome", "11.0.0"],
        syncFullHistory: false,
        markOnlineOnConnect: false,
        connectTimeoutMs: 15000,
        defaultQueryTimeoutMs: 0,
        retryRequestDelayMs: 2000,
        options: { timeout: 10000 }
    });

    // Sauvegarde des credentials
    sock.ev.on('creds.update', saveCreds);

    // Gestion connexion
    let codeRequested = false;
    let pairingTimeout = null;

    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (connection === 'connecting') console.log('📡 Connexion...');

        if (connection === 'open') {
            console.log('\n' + '='.repeat(50));
            console.log('✅✅✅ CONNEXION RÉUSSIE ! ✅✅✅');
            console.log('='.repeat(50));
            console.log('🤖 Bot actif - Archivage + IA');
            console.log('📝 Commandes: .bot off / .bot on');
            console.log('📁 Archives: ./archives/');
            console.log('='.repeat(50));
            codeRequested = false;
            if (pairingTimeout) clearTimeout(pairingTimeout);
        }

        if (connection === 'close') {
            const error = lastDisconnect?.error;
            const statusCode = (error instanceof Boom)?.output?.statusCode;
            const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

            console.log(`❌ Connexion fermée (${error?.message || 'inconnu'})`);

            if (shouldReconnect) {
                console.log('🔄 Reconnexion dans 10s...');
                setTimeout(() => startBot(phoneNumber), 10000);
            } else {
                console.log('🚪 Déconnecté. Supprimez auth_info pour recommencer.');
                rl.close();
            }
        }

        // Code de jumelage (8 chiffres)
        if (!state.creds.registered && phoneNumber && !codeRequested && !qr) {
            codeRequested = true;
            console.log('⏳ Préparation du code...');

            pairingTimeout = setTimeout(async () => {
                try {
                    const code = await sock.requestPairingCode(phoneNumber);
                    console.log('\n' + '='.repeat(50));
                    console.log(`🔐 CODE: \x1b[32m${code}\x1b[0m`);
                    console.log('='.repeat(50));
                    console.log('📱 Entrez ce code dans WhatsApp > Appareils liés');
                } catch (error) {
                    console.error('❌ Erreur code:', error.message);
                    codeRequested = false;
                }
            }, 10000);
        }
    });

    // ============================================
    // GESTION DES MESSAGES (VERSION FINALE)
    // ============================================

    sock.ev.on('messages.upsert', async (event) => {
        try {
            const msg = event.messages[0];
            if (!msg.message) return;
            if (msg.key.remoteJid === 'status@broadcast') return;

            const senderJid = msg.key.remoteJid;
            const timestamp = msg.messageTimestamp * 1000;

            // Récupérer métadonnées (cache)
            let metadata = null;
            if (senderJid.includes('@g.us')) {
                metadata = await getGroupMetadata(sock, senderJid);
            } else {
                metadata = await getContactMetadata(sock, senderJid);
            }

            const displayName = metadata?.pushName || metadata?.subject || senderJid.split('@')[0];

            // ============================================
            // 1. MESSAGES VIEW ONCE
            // ============================================

            if (msg.message?.viewOnceMessage) {
                console.log(`🔐 ViewOnce de ${displayName}`);

                const viewOnce = msg.message.viewOnceMessage.message;

                // Image view once
                if (viewOnce?.imageMessage) {
                    try {
                        const mediaData = await sock.downloadMediaMessage({
                            key: msg.key,
                            message: viewOnce.imageMessage
                        });
                        const fileName = `VIEWONCE_IMG_${moment(timestamp).format('YYYYMMDD_HHmmss')}.jpg`;
                        await archiveMediaFile(senderJid, 'viewonce_image', fileName, mediaData, timestamp);
                    } catch (e) {
                        console.error('❌ Erreur download viewonce image:', e.message);
                    }
                }

                // Vidéo view once
                if (viewOnce?.videoMessage) {
                    try {
                        const mediaData = await sock.downloadMediaMessage({
                            key: msg.key,
                            message: viewOnce.videoMessage
                        });
                        const fileName = `VIEWONCE_VID_${moment(timestamp).format('YYYYMMDD_HHmmss')}.mp4`;
                        await archiveMediaFile(senderJid, 'viewonce_video', fileName, mediaData, timestamp);
                    } catch (e) {
                        console.error('❌ Erreur download viewonce video:', e.message);
                    }
                }

                // Audio view once
                if (viewOnce?.audioMessage) {
                    try {
                        const mediaData = await sock.downloadMediaMessage({
                            key: msg.key,
                            message: viewOnce.audioMessage
                        });
                        const fileName = `VIEWONCE_AUD_${moment(timestamp).format('YYYYMMDD_HHmmss')}.ogg`;
                        await archiveMediaFile(senderJid, 'viewonce_audio', fileName, mediaData, timestamp);
                    } catch (e) {
                        console.error('❌ Erreur download viewonce audio:', e.message);
                    }
                }
            }

            // ============================================
            // 2. MESSAGES TEXTE
            // ============================================

            const messageContent = msg.message?.conversation ||
                msg.message?.extendedTextMessage?.text ||
                msg.message?.imageMessage?.caption ||
                msg.message?.videoMessage?.caption ||
                "";

            if (messageContent) {
                await archiveTextMessage(senderJid, displayName, messageContent, timestamp);
            }

            // ============================================
            // 3. MÉDIAS NORMAUX
            // ============================================

            // Images
            if (msg.message?.imageMessage) {
                try {
                    const mediaData = await sock.downloadMediaMessage(msg);
                    const fileName = `IMG_${moment(timestamp).format('YYYYMMDD_HHmmss')}.jpg`;
                    await archiveMediaFile(senderJid, 'image', fileName, mediaData, timestamp);
                } catch (e) {
                    console.error('❌ Erreur download image:', e.message);
                }
            }

            // Audio
            if (msg.message?.audioMessage) {
                try {
                    const mediaData = await sock.downloadMediaMessage(msg);
                    const isVoice = msg.message.audioMessage.ptt;
                    const ext = isVoice ? 'ogg' : 'mp3';
                    const fileName = `AUDIO_${moment(timestamp).format('YYYYMMDD_HHmmss')}.${ext}`;
                    await archiveMediaFile(senderJid, 'audio', fileName, mediaData, timestamp);
                } catch (e) {
                    console.error('❌ Erreur download audio:', e.message);
                }
            }

            // Vidéo
            if (msg.message?.videoMessage) {
                try {
                    const mediaData = await sock.downloadMediaMessage(msg);
                    const fileName = `VIDEO_${moment(timestamp).format('YYYYMMDD_HHmmss')}.mp4`;
                    await archiveMediaFile(senderJid, 'video', fileName, mediaData, timestamp);
                } catch (e) {
                    console.error('❌ Erreur download video:', e.message);
                }
            }

            // Document
            if (msg.message?.documentMessage) {
                try {
                    const mediaData = await sock.downloadMediaMessage(msg);
                    const docName = msg.message.documentMessage.fileName ||
                        `DOC_${moment(timestamp).format('YYYYMMDD_HHmmss')}.bin`;
                    await archiveMediaFile(senderJid, 'document', docName, mediaData, timestamp);
                } catch (e) {
                    console.error('❌ Erreur download document:', e.message);
                }
            }

            // ============================================
            // 4. COMMANDES (vos messages)
            // ============================================

            if (msg.key.fromMe && messageContent) {
                if (messageContent.toLowerCase() === '.bot off') {
                    isAiActive = false;
                    await sock.sendMessage(senderJid, { text: "🔕 IA désactivée" });
                }
                if (messageContent.toLowerCase() === '.bot on') {
                    isAiActive = true;
                    await sock.sendMessage(senderJid, { text: "🔔 IA activée" });
                }
                return;
            }

            // ============================================
            // 5. RÉPONSE IA
            // ============================================

            if (isAiActive && messageContent && !msg.key.fromMe) {
                console.log(`💬 Message de ${displayName}: "${messageContent.substring(0, 50)}..."`);

                await sock.sendPresenceUpdate('composing', senderJid);
                const replyText = await getMistralResponse(messageContent);
                await sock.sendPresenceUpdate('paused', senderJid);

                await sock.sendMessage(senderJid, { text: replyText });

                // Archiver la réponse du bot
                await archiveTextMessage(senderJid, '🤖 BOT', replyText, Date.now());
                console.log('✅ Réponse envoyée');
            }

        } catch (error) {
            console.error('❌ Erreur message:', error.message);
        }
    });

    return sock;
}

// ============================================
// GESTION ARRÊT
// ============================================

process.on('SIGINT', () => {
    console.log('\n🛑 Arrêt du bot...');
    console.log(`📁 Archives disponibles dans: ${ARCHIVE_DIR}`);
    rl.close();
    process.exit(0);
});

// ============================================
// LANCEMENT
// ============================================

startBot().catch(error => {
    console.error('❌ Erreur fatale:', error);
    rl.close();
});
