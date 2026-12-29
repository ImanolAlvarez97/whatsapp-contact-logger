const { Client, LocalAuth } = require('whatsapp-web.js');
const qrcode = require('qrcode-terminal');

// Pegá acá la URL /exec que te dio Google Apps Script
const SHEETS_WEBHOOK_URL = 'https://script.google.com/macros/s/AKfycbxnTF-XR2pNI8DFsuPcEuEV-MXHLveGXE3dX8OomAHHR6ICtg9pmQMnXyPWz1iUIa2l/exec';

// Cuántas horas hacia atrás revisar al encender el script
const HORAS_ATRAS = 12;

// Memoria local rápida para evitar mandar peticiones repetidas
const numerosSet = new Set();

async function enviarAGoogleSheets(numero, nombre, fechaHora) {
    const res = await fetch(SHEETS_WEBHOOK_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ numero, nombre, fechaHora })
    });
    const json = await res.json();
    return json.status;
}

async function obtenerNumeroReal(id) {
    let numero = id.replace(/@c\.us|@lid/g, '');
    if (id.endsWith('@lid')) {
        try {
            const res = await client.getContactLidAndPhone([id]);
            if (res && res[0] && res[0].pn) {
                numero = res[0].pn.replace(/@c\.us/g, '');
            }
        } catch (e) {
            console.log('No se pudo resolver @lid:', e.message);
        }
    }
    return numero;
}

const client = new Client({
    authStrategy: new LocalAuth(),
    puppeteer: {
        executablePath: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
        headless: false,
        timeout: 60000,
        args: ['--no-sandbox', '--disable-setuid-sandbox']
    }
});

client.on('qr', (qr) => {
    console.log('Escaneá este QR con tu WhatsApp:');
    qrcode.generate(qr, { small: true });
});

client.on('ready', async () => {
    console.log('✅ Conectado. Revisando mensajes de las últimas ' + HORAS_ATRAS + ' horas...');

    try {
        const chats = await client.getChats();
        const limite = Math.floor(Date.now() / 1000) - (HORAS_ATRAS * 3600);
        let nuevos = 0;

        for (const chat of chats) {
            if (chat.isGroup || chat.id._serialized === 'status@broadcast') continue;
            if (chat.id._serialized.endsWith('@newsletter') || chat.id._serialized.endsWith('@broadcast')) continue;
            if (!chat.timestamp || chat.timestamp < limite) continue;
            if (chat.lastMessage && chat.lastMessage.fromMe) continue;

            const numero = await obtenerNumeroReal(chat.id._serialized);
            if (numerosSet.has(numero)) continue;

            const contact = await chat.getContact();
            const nombre = contact.name || contact.pushname || chat.name || 'Sin nombre';
            const ts = (chat.lastMessage && chat.lastMessage.timestamp) ? chat.lastMessage.timestamp : chat.timestamp;
            const fechaHora = new Date(ts * 1000).toLocaleString('es-AR', {
                timeZone: 'America/Argentina/Buenos_Aires',
                hour12: false
            });

            numerosSet.add(numero);
            const status = await enviarAGoogleSheets(numero, nombre, fechaHora);
            if (status === 'ok') {
                nuevos++;
                console.log(`🔄 Recuperado en Sheets: ${nombre} (${numero}) - ${fechaHora}`);
            }
        }

        console.log(nuevos > 0
            ? `✅ Se enviaron ${nuevos} contacto(s) nuevo(s) a Google Sheets.`
            : `ℹ️ No había contactos nuevos pendientes en las últimas ${HORAS_ATRAS} horas.`);
    } catch (error) {
        console.error('Error revisando chats anteriores:', error);
    }

    console.log('👂 Escuchando mensajes nuevos en vivo...');
});

client.on('message', async (msg) => {
    try {
        if (msg.from === 'status@broadcast' || msg.from.endsWith('@newsletter') || msg.from.endsWith('@broadcast')) return;

        const chat = await msg.getChat();
        if (chat.isGroup) return;

        const numero = await obtenerNumeroReal(msg.from);
        if (numerosSet.has(numero)) return;

        const contact = await msg.getContact();
        const nombre = contact.name || contact.pushname || chat.name || 'Sin nombre';
        const fechaHora = new Date(msg.timestamp * 1000).toLocaleString('es-AR', {
            timeZone: 'America/Argentina/Buenos_Aires',
            hour12: false
        });

        numerosSet.add(numero);
        const status = await enviarAGoogleSheets(numero, nombre, fechaHora);
        if (status === 'ok') {
            console.log(`📥 Nuevo contacto en Sheets: ${nombre} (${numero}) - ${fechaHora}`);
        } else if (status === 'duplicado') {
            console.log(`ℹ️ Ya estaba en Sheets: ${nombre} (${numero})`);
        }
    } catch (error) {
        console.error('Error procesando mensaje:', error);
    }
});

client.initialize();
