export async function bytes(name) {
    const url = new URL(name, import.meta.url);
    if(url.protocol === 'file:') {
        const { readFile } = await import('node:fs/promises');
        return new Uint8Array(await readFile(url));
    }
    const response = await fetch(url);
    if (!response.ok) throw Error('Cannot load '+name+' ('+response.status+')');
    return new Uint8Array(await response.arrayBuffer());
}
