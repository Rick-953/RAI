'use strict';

const ASTRA = 'gpt-6.3-astra';
const FORMATS = new Map([
    ['audio/mpeg', 'mp3'], ['audio/mp3', 'mp3'], ['audio/x-mp3', 'mp3'], ['audio/x-mpeg', 'mp3'],
    ['audio/wav', 'wav'], ['audio/wave', 'wav'], ['audio/x-wav', 'wav'], ['audio/vnd.wave', 'wav']
]);

function audioError(code, message, status = 400) {
    return Object.assign(new Error(message), { code, status, statusCode: status });
}

function decodeAudio(data, limit) {
    if (!data || data.length > Math.ceil(limit / 3) * 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return null;
    const bytes = Buffer.from(data, 'base64');
    if (!bytes.length || bytes.length > limit || bytes.toString('base64').replace(/=+$/, '') !== data.replace(/=+$/, '')
        || (data.includes('=') && data.length % 4)) return null;
    return bytes;
}

function astraAudioPart(bytes, mimeType, name) {
    const format = FORMATS.get(mimeType);
    const extension = /\.([^.]+)$/.exec(name || '')?.[1].toLowerCase();
    if (!format || (extension && extension !== format && !(format === 'wav' && extension === 'wave'))) {
        throw audioError('audio_format_unsupported', 'GPT 6.3 Astra requires WAV or MP3 with matching file type.');
    }
    // Check the container before forwarding. The provider handles codec decoding.
    const wave = bytes.length > 12 && bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WAVE';
    const mp3 = (bytes.length > 10 && bytes.toString('latin1', 0, 3) === 'ID3') ||
        (bytes.length > 4 && bytes[0] === 0xff && (bytes[1] & 0xe6) === 0xe2 && (bytes[1] & 0x18) !== 8);
    if (!(format === 'wav' ? wave : mp3)) throw audioError('audio_invalid', 'Invalid or mismatched WAV/MP3 audio.');
    return { data: bytes.toString('base64'), format };
}

function assertAudioDelivered(body, expected) {
    if (!expected) return;
    let count = 0;
    for (const message of body.messages) {
        if (message.role !== 'user' || !Array.isArray(message.content)) continue;
        for (const part of message.content) {
            if (part.type === 'input_audio' && part.input_audio?.data) count++;
        }
    }
    if (body.model !== ASTRA || count !== expected) {
        throw audioError('context_audio_missing', 'Audio could not be retained. Start a shorter conversation and attach the audio again.');
    }
}

module.exports = { ASTRA, audioError, decodeAudio, astraAudioPart, assertAudioDelivered };
