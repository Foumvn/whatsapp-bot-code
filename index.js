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

// Configuration
const MISTRAL_API_KEY = 'LdHmWp1zphUfEVoJNq1GKhLqMQlirWjy';
const logger = P({ level: 'silent' });

// Interface pour lire l'entrée utilisateur
const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout
});

/**
 * Fonction pour appeler l'API Mistral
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
        console.error('❌ Erreur Mistral API:', error.response ? error.response.data : error.message);
        return "Désolé, je rencontre une petite difficulté technique pour réfléchir à votre demande. Pouvez-vous répéter ?";
    }
}

/**
 * Fonction pour archiver les messages
 */
function archiveMessage(jid, role, text) {
    try {
        const archivesDir = path.join(__dirname, 'archives');
        if (!fs.existsSync(archivesDir)) {
            fs.mkdirSync(archivesDir);
        }

        const fileName = `${jid.split('@')[0]}.json`;
        const filePath = path.join(archivesDir, fileName);

        let history = [];
        if (fs.existsSync(filePath)) {
            const data = fs.readFileSync(filePath, 'utf8');
            try {
                history = JSON.parse(data);
            } catch (e) {
                history = [];
            }
        }

        history.push({
            timestamp: new Date().toISOString(),
            role: role, // 'user' ou 'bot'
            content: text
        });

        fs.writeFileSync(filePath, JSON.stringify(history, null, 2), 'utf8');
    } catch (error) {
        console.error('❌ Erreur lors de l\'archivage:', error.message);
    }
}

/**
 * Demander le code à l'utilisateur
 */
function askForCode(phoneNumber) {
    return new Promise((resolve) => {
        console.log(`\n📱 NUMÉRO DÉTECTÉ: ${phoneNumber}`);
        console.log('\n🔑 Pour vous connecter:');
        console.log('   1. Ouvrez WhatsApp sur votre téléphone');
        console.log('   2. Allez dans Menu (⋮) → Appareils liés → Lier un appareil');
        console.log('   3. Choisissez "Lier avec un numéro de téléphone"');
        console.log('   4. Entrez ce numéro: \x1b[32m' + phoneNumber + '\x1b[0m');
        console.log('   5. Un code à 8 chiffres s\'affichera sur votre téléphone');
        console.log('\n⌨️  Entrez le code à 8 chiffres ci-dessous:');

        rl.question('>>> ', (code) => {
            resolve(code.trim());
        });
    });
}

// État global du bot
let isAiActive = true;

/**
 * Fonction principale du Bot
 */
async function startBot(savedNumber = null) {
    console.log('\n🚀 Démarrage du bot WhatsApp...');
    console.log('='.repeat(50));

    const { state, saveCreds } = await useMultiFileAuthState('auth_info');
    const { version, isLatest } = await fetchLatestBaileysVersion();

    console.log(`📦 Version Baileys: ${version.join('.')} (${isLatest ? 'dernière' : 'mise à jour disponible'})`);

    // On récupère le numéro (soit passé au reboot, soit par l'utilisateur)
    let phoneNumber = savedNumber;

    if (!state.creds.registered && !phoneNumber) {
        console.log('\n📞 Pour commencer, nous avons besoin de votre numéro de téléphone');
        console.log('Format: indicatif + numéro (exemple: 237657933330)');

        phoneNumber = await new Promise((resolve) => {
            rl.question('Numéro avec indicatif (sans + ni espaces): ', (num) => {
                resolve(num.trim());
            });
        });
    }

    const sock = makeWASocket({
        version,
        auth: {
            creds: state.creds,
            keys: makeCacheableSignalKeyStore(state.keys, logger),
        },
        printQRInTerminal: false,
        logger: logger,
        // Utilisation d'un profil Chrome sur Windows, plus commun
        browser: ["Windows", "Chrome", "11.0.0"],
        syncFullHistory: false,
        linkPreviewImageThumbnailWidth: 192,
        markOnlineOnConnect: false, // Ne pas se mettre en ligne immédiatement
        connectTimeoutMs: 15000,    // 15 secondes de timeout
        defaultQueryTimeoutMs: 0,
        retryRequestDelayMs: 2000,
        // Ajout d'un timeout de socket pour éviter les blocages
        options: {
            timeout: 10000
        }
    });

    sock.ev.on('creds.update', saveCreds);

    // État pour gérer les cycles de connexion
    let codeRequested = false;
    let pairingTimeout = null;

    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (connection === 'connecting') {
            console.log('📡 Tentative de connexion aux serveurs WhatsApp...');
        }

        if (connection === 'open') {
            console.log('\n' + '='.repeat(50));
            console.log('✅✅✅ CONNEXION RÉUSSIE ! ✅✅✅');
            console.log('='.repeat(50));
            console.log('🤖 Bot actif avec Mistral AI intégré.');
            codeRequested = false;
            if (pairingTimeout) clearTimeout(pairingTimeout);
            return;
        }

        if (connection === 'close') {
            const error = lastDisconnect?.error;
            const statusCode = (error instanceof Boom)?.output?.statusCode;
            const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

            console.log(`❌ Connexion fermée.`);
            if (error) {
                console.log(`⚠️  Raison : ${error.message} (Code: ${statusCode || 'inconnu'})`);
            }

            codeRequested = false;
            if (pairingTimeout) clearTimeout(pairingTimeout);

            if (shouldReconnect) {
                // Délai de reconnexion progressif (5s, 10s, 15s...)
                const delay = 10000;
                console.log(`🔄 Nouvelle tentative dans ${delay / 1000} secondes...`);
                setTimeout(() => startBot(phoneNumber), delay);
            } else {
                console.log('🚪 Déconnecté définitivement. Supprimez "auth_info" pour recommencer.');
                rl.close();
            }
            return;
        }

        // LOGIQUE DE PAIRING (Code à 8 chiffres)
        if (!state.creds.registered && phoneNumber && !codeRequested && !qr) {
            codeRequested = true;

            console.log(`⏳ On attend que la connexion soit stable avant de demander le code...`);

            pairingTimeout = setTimeout(async () => {
                try {
                    // Vérification si on est toujours déconnecté
                    if (sock.authState.creds.registered) return;

                    console.log(`\n🔑 Demande de code de jumelage pour ${phoneNumber}...`);
                    const code = await sock.requestPairingCode(phoneNumber);
                    console.log(`\n👉 VOTRE CODE DE JUMELAGE EST : \x1b[32m${code}\x1b[0m`);
                    console.log('Entrez ce code dans "Lier avec un numéro de téléphone" sur votre mobile.');
                } catch (error) {
                    console.error('\n❌ Erreur lors de la demande de code :', error.message);
                    codeRequested = false;
                }
            }, 10000); // 10 secondes d'attente
        }
    });

    sock.ev.on('messages.upsert', async (event) => {
        try {
            const message = event.messages[0];
            if (!message.message) return;
            if (message.key.remoteJid === 'status@broadcast') return;

            const senderJid = message.key.remoteJid;
            const messageContent =
                message.message?.conversation ||
                message.message?.extendedTextMessage?.text ||
                message.message?.imageMessage?.caption ||
                "";

            if (!messageContent) return;

            // --- GESTION DES COMMANDES (Par vous-même) ---
            if (message.key.fromMe) {
                if (messageContent.toLowerCase() === '.bot off') {
                    isAiActive = false;
                    await sock.sendMessage(senderJid, { text: "🔕 **IA Désactivée**. Je ne répondrai plus automatiquement." });
                    console.log("🤖 IA mise en pause par l'utilisateur.");
                    return;
                }
                if (messageContent.toLowerCase() === '.bot on') {
                    isAiActive = true;
                    await sock.sendMessage(senderJid, { text: "🔔 **IA Activée**. Je reprends les réponses automatiques." });
                    console.log("🤖 IA réactivée par l'utilisateur.");
                    return;
                }
                return; // Ne pas répondre à nos propres messages (sauf commandes)
            }

            console.log(`\n📩 Message de ${senderJid}: "${messageContent}"`);

            // --- ARCHIVAGE DU MESSAGE ENTRANT ---
            archiveMessage(senderJid, 'user', messageContent);

            // --- RÉPONSE AUTOMATIQUE (Si activée) ---
            if (isAiActive) {
                // Simuler une frappe
                await sock.sendPresenceUpdate('composing', senderJid);

                // Obtenir la réponse de Mistral
                const replyText = await getMistralResponse(messageContent);

                // --- ARCHIVAGE DE LA RÉPONSE DU BOT ---
                archiveMessage(senderJid, 'bot', replyText);

                // Arrêter de simuler la frappe et envoyer
                await sock.sendPresenceUpdate('paused', senderJid);
                await sock.sendMessage(senderJid, { text: replyText });

                console.log(`✅ Réponse Mistral envoyée.`);
            } else {
                console.log(`ℹ️ Bot en pause. Message ignoré.`);
            }

        } catch (error) {
            console.error('❌ Erreur traitement message:', error);
        }
    });

    return sock;
}

process.on('SIGINT', () => {
    console.log('\n🛑 Arrêt...');
    rl.close();
    process.exit(0);
});

startBot().catch(error => {
    console.error('❌ Erreur fatale:', error);
});
