const ESC = "\x1b";
const APC_START = `${ESC}_G`;
const APC_END = `${ESC}\\`;

const MAX_PAYLOAD_CHUNK_SIZE = 4096;

function chunked(control: string, pngBase64: string): string {
  let out = "";
  for (let i = 0; i < pngBase64.length; i += MAX_PAYLOAD_CHUNK_SIZE) {
    const more = i + MAX_PAYLOAD_CHUNK_SIZE < pngBase64.length ? 1 : 0;
    const keys = i === 0 ? `${control},m=${more}` : `m=${more}`;
    out += `${APC_START}${keys};${pngBase64.slice(i, i + MAX_PAYLOAD_CHUNK_SIZE)}${APC_END}`;
  }
  return out;
}

export function display(id: number, placementId: number, pngBase64: string): string {
  // q=2: nothing reads the replies.
  return chunked(`a=T,f=100,t=d,i=${id},p=${placementId},C=1,q=2`, pngBase64);
}

export function deleteAll(): string {
  return `${APC_START}a=d,d=A${APC_END}`;
}
