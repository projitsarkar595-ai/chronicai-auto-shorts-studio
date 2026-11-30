import fs from 'node:fs';
import path from 'node:path';

export async function uploadYoutubeCaptionTrack(youtube, { root, captionPath, videoId, language }) {
  const absolutePath = path.resolve(root, captionPath);
  const relativePath = path.relative(path.resolve(root), absolutePath);
  if (!relativePath || relativePath === '..' || relativePath.startsWith(`..${path.sep}`) || path.isAbsolute(relativePath)) {
    throw new Error('Caption file path is invalid.');
  }
  if (!fs.existsSync(absolutePath)) throw new Error('Generated subtitle file is missing.');

  return youtube.captions.insert({
    part: ['snippet'],
    requestBody: {
      snippet: {
        videoId,
        language,
        name: 'Generated captions',
        isDraft: false
      }
    },
    media: {
      body: fs.createReadStream(absolutePath),
      mimeType: 'application/octet-stream'
    }
  });
}

export function isYoutubeCaptionAlreadyExists(error) {
  return Number(error?.code || error?.response?.status) === 409 ||
    /captionExists/i.test(String(error?.message || ''));
}
