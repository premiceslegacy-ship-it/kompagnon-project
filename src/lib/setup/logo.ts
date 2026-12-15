import { Buffer } from 'node:buffer'

// A company logo is public. Re-encode pixels so location metadata, comments and
// unrelated bytes from the original never reach the public storage bucket.
export async function decodeSetupLogo(file: File, maxBytes: number): Promise<{file: File; ext:'png'|'jpg'} | null> {
  const bytes = Buffer.from(await file.arrayBuffer())
  const maxPixels = 2_000_000
  try {
    let encoded: Buffer, ext: 'png'|'jpg'
    if (file.type === 'image/png' && bytes.length >= 33 && bytes.toString('hex',0,8) === '89504e470d0a1a0a' && bytes.toString('ascii',12,16) === 'IHDR') {
      const area = bytes.readUInt32BE(16) * bytes.readUInt32BE(20)
      if (!area || area > maxPixels) return null
      const { PNG } = await import('pngjs'); const image = PNG.sync.read(bytes,{checkCRC:true})
      encoded = PNG.sync.write(image); ext = 'png'
    } else if (file.type === 'image/jpeg' && bytes.readUInt16BE(0) === 0xffd8 && bytes.readUInt16BE(bytes.length-2) === 0xffd9) {
      const jpeg = await import('jpeg-js'); const { data,width,height } = jpeg.decode(bytes,{useTArray:true,maxResolutionInMP:2,maxMemoryUsageInMB:48,tolerantDecoding:false})
      encoded = jpeg.encode({data,width,height},80).data; ext = 'jpg'
    } else return null
    if (encoded.length > maxBytes) return null
    const output = Uint8Array.from(encoded)
    return {file:new File([output],'logo.'+ext,{type:file.type}),ext}
  } catch { return null } // Malformed header, compressed data or dimensions.
}
