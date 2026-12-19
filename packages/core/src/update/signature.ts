import { verify } from 'node:crypto';

// Pin the release key in the installed application, independently of the HTTPS host.
export function trustedRelease(info: unknown, publicKey: string): boolean {
  try {
    if (!info || typeof info !== 'object') return false;
    const {version,files,signature,packages} = info as Record<string,unknown>;
    if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version) || packages != null ||
        !Array.isArray(files) || files.length !== 1 || typeof signature !== 'string') return false;
    const {url,sha512,size} = files[0] as Record<string,unknown>;
    if (url !== 'Rimi-Setup-'+version+'.exe' || typeof sha512 !== 'string' || !Number.isSafeInteger(size)) return false;
    return verify(null, Buffer.from(JSON.stringify([version,url,sha512,size])), publicKey, Buffer.from(signature,'base64'));
  } catch { return false; }
}
