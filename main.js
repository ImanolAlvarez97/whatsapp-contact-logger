const { app, BrowserWindow, ipcMain, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const { Client, LocalAuth } = require('whatsapp-web.js');
const QRCode = require('qrcode');
const { autoUpdater } = require('electron-updater');

const CONFIG_PATH = path.join(app.getPath('userData'), 'config.json');
const DEFAULT_CONFIG = {
    webhookUrl: 'https://script.google.com/macros/s/AKfycbwW-hrsAvKkDQ4bEa3DdeECKH7QUzGP3fnxDErNOddtroJx-1Od2AfKf1QC-xfxel9I/exec',
    horasAtras: 12,
    geminiApiKey: '',
    geminiModel: 'gemini-2.5-flash',
    promptVentas: 'Sos un setter de ventas cercano y profesional. Leé el historial de la conversación y redactá UNA sola respuesta corta (2 a 3 líneas máximo) en español rioplatense para avanzar al siguiente paso de la charla. No inventes precios ni enlaces. Devolvé únicamente el texto del mensaje listo para enviar.'
};

const WEBHOOK_TIMEOUT_MS = 30000; // Apps Script puede esperar hasta 20s por el LockService

function detectarProyecto(texto) {
  const t = String(texto || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, ''); // saca tildes

  let proyecto = '';
  let formArr = undefined;

  if (/\b(webinar|clase|5\s*de\s*enero|5\/0?1)\b/.test(t)) {
    proyecto = 'WEBINAR 5/01';
  } else if (/\b(arrasa|la\s*raza)\b/.test(t)) {
    proyecto = 'ARRASA';
  }

  if (/\b(formulario|form)\b/.test(t) && proyecto === 'ARRASA') {
    formArr = true;
  }

  return { proyecto, formArr };
}

function leerConfig() {
    try {
        if (fs.existsSync(CONFIG_PATH)) {
            return { ...DEFAULT_CONFIG, ...JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')) };
        }
    } catch (e) {}
    return { ...DEFAULT_CONFIG };
}

function guardarConfig(cfg) {
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2), 'utf8');
}

let mainWindow;
let client = null;
let botActivo = false;
let numeroVinculacion = '';
const numerosSet = new Set();

const contadorMensajes = new Map(); // numero -> cantidad de mensajes

function esCierreArrasa(texto) {
    const t = String(texto || '')
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '');
    return t.includes('ya eres parte del arrasa tu 2027');
}

// Llamada única al webhook de Apps Script: timeout, chequeo de HTTP y parseo de JSON
async function llamarWebhook(webhookUrl, payload) {
    const opciones = {
        redirect: 'follow',
        signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS)
    };
    if (payload) {
        opciones.method = 'POST';
        opciones.headers = { 'Content-Type': 'text/plain;charset=utf-8' };
        opciones.body = JSON.stringify(payload);
    } else {
        opciones.method = 'GET';
    }

    const res = await fetch(webhookUrl, opciones);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
    try {
        return JSON.parse(text);
    } catch (e) {
        throw new Error('Respuesta inválida del script (no es JSON)');
    }
}

async function actualizarEstadoEnSheets(webhookUrl, numero, cambios) {
    if (!webhookUrl || !webhookUrl.endsWith('/exec')) return;
    return llamarWebhook(webhookUrl, { accion: 'actualizar', numero, ...cambios });
}

const contactosSesion = [];

function enviarUI(canal, dato) {
    if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send(canal, dato);
    }
}

function log(texto) {
    const hora = new Date().toLocaleTimeString('es-AR', {
        timeZone: 'America/Argentina/Buenos_Aires',
        hour12: false
    });
    enviarUI('log', `[${hora}] ${texto}`);
}

async function enviarAGoogleSheets(webhookUrl, numero, nombre, fechaHora, mensaje = '') {
    if (!webhookUrl || !webhookUrl.endsWith('/exec')) {
        throw new Error('URL de Google Sheets inválida. Configurala en la pestaña Configuración.');
    }

    const { proyecto, formArr } = detectarProyecto(mensaje);

    const payload = {
        accion: 'nuevo',
        numero,
        nombre,
        fechaHora,
        mensaje,
        proyecto,
        estado: 'RESPONDIO',
        ...(formArr !== undefined ? { formArr } : {})
    };

    const json = await llamarWebhook(webhookUrl, payload);
    return json.status;
}

async function obtenerNumeroReal(id) {
    let numero = id.replace(/@c\.us|@lid/g, '');
    if (id.endsWith('@lid') && client) {
        try {
            const res = await client.getContactLidAndPhone([id]);
            if (res && res[0] && res[0].pn) {
                numero = res[0].pn.replace(/@c\.us/g, '');
            }
        } catch (e) {}
    }
    return numero;
}

async function iniciarBot() {
    if (botActivo) return;
    botActivo = true;
    const cfg = leerConfig();

    enviarUI('estado', 'conectando');
    log('Iniciando motor de WhatsApp Web...');

    client = new Client({
        authStrategy: new LocalAuth({
            dataPath: path.join(app.getPath('userData'), 'wwebjs_auth')
        }),
        puppeteer: {
            executablePath: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
            headless: true,
            timeout: 60000,
            args: ['--no-sandbox', '--disable-setuid-sandbox']
        },
        ...(numeroVinculacion ? {
            pairWithPhoneNumber: {
                phoneNumber: numeroVinculacion,
                showNotification: true,
                intervalMs: 180000 // refresca el código cada 3 minutos si no se usó
            }
        } : {})
    });

    client.on('qr', async (qr) => {
        try {
            const qrDataUrl = await QRCode.toDataURL(qr, { width: 260, margin: 2 });
            enviarUI('qr', qrDataUrl);
            enviarUI('estado', 'qr');
            log('📱 Escaneá el código QR desde tu celular para vincular WhatsApp.');
        } catch (err) {
            log('Error generando imagen QR: ' + err.message);
        }
    });

    client.on('code', (code) => {
        log(`🔑 Código de vinculación generado: ${code}`);
        enviarUI('estado', 'qr');
        enviarUI('codigo-vinculacion', code);
    });

    client.on('authenticated', () => {
        enviarUI('qr', null);
        log('🔐 Sesión autenticada correctamente.');
    });

    client.on('ready', async () => {
        enviarUI('qr', null);
        enviarUI('estado', 'conectado');
        const miNombre = client.info?.pushname || 'Sin nombre';
        const miNumero = client.info?.wid?.user || 'Desconocido';
        log(`👤 Sesión vinculada: ${miNombre} (+${miNumero})`);
        const horas = Number(cfg.horasAtras) || 0;
        log(`✅ Conectado. Revisando mensajes de las últimas ${horas} horas...`);

        if (horas > 0) {
            try {
                const chats = await client.getChats();
                const limite = Math.floor(Date.now() / 1000) - (horas * 3600);
                let nuevos = 0;

                for (const chat of chats) {
                    if (chat.isGroup || chat.id._serialized === 'status@broadcast') continue;
                    if (chat.id._serialized.endsWith('@newsletter') || chat.id._serialized.endsWith('@broadcast')) continue;
                    if (!chat.timestamp || chat.timestamp < limite) continue;
                    if (chat.lastMessage && chat.lastMessage.fromMe) continue;

                    let numero = null;
                    try {
                        numero = await obtenerNumeroReal(chat.id._serialized);
                        if (numerosSet.has(numero)) continue;
                        numerosSet.add(numero); // reservo antes de enviar

                        const contact = await chat.getContact();
                        const nombre = contact.name || contact.pushname || chat.name || 'Sin nombre';
                        const ts = (chat.lastMessage && chat.lastMessage.timestamp) ? chat.lastMessage.timestamp : chat.timestamp;
                        const fechaHora = new Date(ts * 1000).toLocaleString('es-AR', {
                            timeZone: 'America/Argentina/Buenos_Aires',
                            hour12: false
                        });
                        const mensaje = (chat.lastMessage && chat.lastMessage.body)
                            ? chat.lastMessage.body
                            : '[Sin texto / multimedia]';

                        const status = await enviarAGoogleSheets(cfg.webhookUrl, numero, nombre, fechaHora, mensaje);
                        if (status === 'ok') {
                            const item = { numero, nombre, fechaHora, mensaje };
                            contactosSesion.unshift(item);
                            enviarUI('nuevo-contacto', item);
                            nuevos++;
                            log(`🔄 Recuperado en Sheets: ${nombre} (${numero})`);
                        } else if (status !== 'duplicado') {
                            throw new Error('Sheets respondió: ' + status);
                        }
                    } catch (e) {
                        if (numero) numerosSet.delete(numero); // libero para que reintente
                        log(`⚠️ Falló barrido para ${numero || chat.id._serialized}: ${e.message}`);
                    }
                }
                log(nuevos > 0
                    ? `✅ Barrido listo: ${nuevos} contacto(s) nuevo(s) enviado(s).`
                    : `ℹ️ No había contactos pendientes en las últimas ${horas} horas.`);
            } catch (error) {
                log('⚠️ Error en barrido: ' + error.message);
            }
        }

        log('👂 Escuchando mensajes nuevos en vivo...');
    });

    client.on('message_create', async (msg) => {
        try {
            if (msg.from === 'status@broadcast' || msg.from.endsWith('@newsletter') || msg.from.endsWith('@broadcast')) return;
            const chat = await msg.getChat();
            if (chat.isGroup) return;

            const numero = await obtenerNumeroReal(msg.fromMe ? msg.to : msg.from);
            const texto = msg.body || '';
            const cfg = leerConfig();

            // Sumar al contador de mensajes de esta conversación
            const total = (contadorMensajes.get(numero) || 0) + 1;
            contadorMensajes.set(numero, total);

            // 1. Si lo envió TU NOVIA
            if (msg.fromMe) {
                if (esCierreArrasa(texto)) {
                    await actualizarEstadoEnSheets(cfg.webhookUrl, numero, {
                        instancia: 'CERRADO',
                        confArrasa: true,
                        estado: 'RESPONDIO'
                    });
                    log(`✅ Caso CERRADO automáticamente: ${numero}`);
                } else if (total < 3) {
                    await actualizarEstadoEnSheets(cfg.webhookUrl, numero, {
                        estado: 'VISTO',
                        instancia: 'PENDIENTE'
                    });
                }
                return;
            }

            // 2. Si lo envió EL LEAD y es nuevo en esta sesión
            if (!numerosSet.has(numero)) {
                if (!texto.trim() && !msg.hasMedia) return;

                numerosSet.add(numero); // Reservamos antes de cualquier await
                try {
                    const contact = await msg.getContact();
                    const nombre = contact.name || contact.pushname || chat.name || 'Sin nombre';
                    const fechaHora = new Date(msg.timestamp * 1000).toLocaleString('es-AR', {
                        timeZone: 'America/Argentina/Buenos_Aires',
                        hour12: false
                    });
                    const mensaje = texto.trim() ? texto : '[Sin texto / multimedia]';

                    const status = await enviarAGoogleSheets(cfg.webhookUrl, numero, nombre, fechaHora, mensaje);
                    if (status === 'ok') {
                        const item = { numero, nombre, fechaHora, mensaje };
                        contactosSesion.unshift(item);
                        enviarUI('nuevo-contacto', item);
                        log(`🆕 Nuevo contacto en Sheets: ${nombre} (${numero})`);
                    } else if (status === 'duplicado') {
                        if (texto.trim()) {
                            // Si ya existía en Sheets pero sin texto o sin proyecto, lo completamos
                            const { proyecto, formArr } = detectarProyecto(texto);
                            await actualizarEstadoEnSheets(cfg.webhookUrl, numero, {
                                mensaje: texto,
                                ...(proyecto ? { proyecto } : {}),
                                ...(formArr !== undefined ? { formArr } : {})
                            });
                        }
                    } else {
                        throw new Error('Sheets respondió: ' + status);
                    }
                } catch (e) {
                    numerosSet.delete(numero); // Si falló, liberamos para que reintente
                    throw e;
                }
                return;
            }

            // 3. Si lo envió EL LEAD y ya existía en la sesión
            if (texto.trim()) {
                // Si el primero había sido multimedia sin texto, este completa el mensaje y proyecto
                const { proyecto, formArr } = detectarProyecto(texto);
                if (proyecto || total >= 3) {
                    await actualizarEstadoEnSheets(cfg.webhookUrl, numero, {
                        mensaje: texto,
                        ...(proyecto ? { proyecto } : {}),
                        ...(formArr !== undefined ? { formArr } : {}),
                        ...(total >= 3 ? { estado: 'RESPONDIO', instancia: 'EN CONVERSACION' } : {})
                    });
                    if (total >= 3) {
                        log(`💬 En conversación / RESPONDIO: ${numero} (${total} msgs)`);
                    }
                }
            }

        } catch (error) {
            log('⚠️ Error procesando mensaje: ' + error.message);
        }
    });

    client.on('disconnected', async (reason) => {
        log('🔌 Desconectado: ' + reason);
        try { await client.destroy(); } catch (e) {}
        client = null;
        enviarUI('estado', 'detenido');
        botActivo = false;
    });

    try {
        await client.initialize();
    } catch (err) {
        log('❌ Error al iniciar: ' + err.message);
        try { await client.destroy(); } catch (e) {}
        client = null;
        enviarUI('estado', 'detenido');
        botActivo = false;
    }
}

async function detenerBot() {
    if (client) {
        log('🛑 Deteniendo bot...');
        try {
            await client.destroy();
        } catch (e) {}
        client = null;
    }
    botActivo = false;
    enviarUI('qr', null);
    enviarUI('estado', 'detenido');
    log('Bot detenido.');
}

function createWindow() {
    mainWindow = new BrowserWindow({
        width: 1120,
        height: 700,
        minWidth: 900,
        minHeight: 580,
        backgroundColor: '#111b21',
        autoHideMenuBar: true,
        webPreferences: {
            nodeIntegration: true,
            contextIsolation: false
        }
    });
    mainWindow.loadFile('index.html');

    mainWindow.webContents.once('did-finish-load', () => {
        iniciarBot();
    });
}

app.whenReady().then(() => {
    createWindow();
    if (app.isPackaged) {
        autoUpdater.checkForUpdatesAndNotify().catch(() => {});
    }
});

autoUpdater.on('update-available', () => {
    log('⬇️ Nueva versión detectada. Descargando en segundo plano...');
});

autoUpdater.on('update-downloaded', () => {
    log('✅ Actualización lista. Cerrá y volvé a abrir la app para instalarla.');
});

autoUpdater.on('error', (err) => {
    log('⚠️ Error buscando actualizaciones: ' + err.message);
});

app.on('window-all-closed', async () => {
    await detenerBot();
    if (process.platform !== 'darwin') app.quit();
});

ipcMain.handle('get-config', () => leerConfig());
ipcMain.handle('save-config', (e, cfg) => {
    guardarConfig(cfg);
    log('💾 Configuración guardada.');
    return true;
});
ipcMain.handle('get-contactos', () => contactosSesion);
ipcMain.on('iniciar-bot', () => {
    numeroVinculacion = '';
    iniciarBot();
});
ipcMain.on('detener-bot', () => detenerBot());
ipcMain.on('abrir-sheets', () => {
    shell.openExternal('https://docs.google.com/spreadsheets/');
});
ipcMain.handle('obtener-metricas', async () => {
    const cfg = leerConfig();
    if (!cfg.webhookUrl || !cfg.webhookUrl.endsWith('/exec')) {
        throw new Error('URL de Google Sheets no configurada.');
    }
    return llamarWebhook(cfg.webhookUrl);
});
ipcMain.handle('vincular-por-numero', async (e, numero) => {
    const limpio = String(numero || '').replace(/\D/g, '');
    if (limpio.length < 10) {
        throw new Error('Ingresá el número con código de país (ej: 5491144195700).');
    }
    numeroVinculacion = limpio;
    await detenerBot();
    iniciarBot();
    return true;
});
// Listar chats individuales recientes para la pestaña Borradores IA
ipcMain.handle('obtener-chats', async (e, soloPendientes = false) => {
    if (!client) throw new Error('El bot no está conectado a WhatsApp.');
    const chats = await client.getChats();
    const filtrados = [];

    for (const chat of chats) {
        if (chat.isGroup) continue;
        const id = chat.id._serialized;
        if (id === 'status@broadcast' || id.endsWith('@newsletter') || id.endsWith('@broadcast')) continue;
        if (soloPendientes && chat.lastMessage && chat.lastMessage.fromMe) continue;

        filtrados.push({
            id,
            nombre: chat.name || id.replace(/@c\.us|@lid/g, ''),
            ultimoMensaje: (chat.lastMessage && chat.lastMessage.body) ? chat.lastMessage.body : '[Sin texto / multimedia]',
            fromMe: Boolean(chat.lastMessage && chat.lastMessage.fromMe),
            timestamp: chat.timestamp || 0
        });
    }

    filtrados.sort((a, b) => b.timestamp - a.timestamp);
    return filtrados.slice(0, 40);
});

// Traer los últimos 20 mensajes de un chat formateados como diálogo
ipcMain.handle('obtener-mensajes-chat', async (e, chatId, limite = 20) => {
    if (!client) throw new Error('El bot no está conectado a WhatsApp.');
    const chat = await client.getChatById(chatId);
    const msgs = await chat.fetchMessages({ limit: limite });

    return msgs
        .filter(m => m.body && m.body.trim())
        .map(m => ({
            fromMe: m.fromMe,
            autor: m.fromMe ? 'Vos' : 'Lead',
            texto: m.body.trim(),
            timestamp: m.timestamp
        }));
});

// Generar borrador usando Gemini API (con la key y el prompt de Configuración)
ipcMain.handle('generar-borrador-ia', async (e, { historialTexto, promptPersonalizado }) => {
    const cfg = leerConfig();
    const apiKey = (cfg.geminiApiKey || '').trim();
    if (!apiKey) {
        throw new Error('Cargá tu API Key de Gemini en la pestaña Configuración.');
    }

    const model = (cfg.geminiModel || 'gemini-3.5-flash-lite').trim();
    const instrucciones = (promptPersonalizado || cfg.promptVentas || DEFAULT_CONFIG.promptVentas).trim();

    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const body = {
        contents: [
            {
                parts: [
                    {
                        text: `${instrucciones}\n\n---\nHistorial de la conversación:\n${historialTexto}\n---\nRedactá la próxima respuesta:`
                    }
                ]
            }
        ],
        generationConfig: {
            temperature: 0.7,
            maxOutputTokens: 300
        }
    };

    const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(25000)
    });

    if (!res.ok) {
        const errText = await res.text();
        throw new Error(`Error Gemini (${res.status}): ${errText.slice(0, 180)}`);
    }

    const data = await res.json();
    const borrador = data?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!borrador) throw new Error('Gemini no devolvió texto.');
    return borrador.trim();
});

// Enviar el borrador directamente al chat desde la app
ipcMain.handle('enviar-mensaje-chat', async (e, { chatId, texto }) => {
    if (!client) throw new Error('El bot no está conectado a WhatsApp.');
    if (!texto || !texto.trim()) throw new Error('El mensaje está vacío.');
    await client.sendMessage(chatId, texto.trim());
    log(`📤 Mensaje enviado por Borradores IA a ${chatId}`);
    return true;
});
