/** A UUIDv4 even on plain HTTP, where browsers omit crypto.randomUUID. */
export function randomUUID() {
    if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();

    const bytes = crypto.getRandomValues(new Uint8Array(16));
    let id = '';
    for (let [i, byte] of bytes.entries()) {
        // Set the version (0100) and variant (10), keeping the other bits random.
        if (i === 6) byte = (byte & 0x0f) | 0x40;
        if (i === 8) byte = (byte & 0x3f) | 0x80;
        if (i === 4 || i === 6 || i === 8 || i === 10) id += '-';
        id += byte.toString(16).padStart(2, '0');
    }
    return id;
}
