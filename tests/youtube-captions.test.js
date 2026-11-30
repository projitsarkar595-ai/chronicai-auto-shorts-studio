import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isYoutubeCaptionAlreadyExists, uploadYoutubeCaptionTrack } from '../backend/youtube-captions.js';

test('caption upload sends the generated SRT as a YouTube caption track', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'chronicai-youtube-caption-test-'));
  try {
    writeFileSync(path.join(root, 'clip.srt'), '1\n00:00:00,000 --> 00:00:02,000\nHello\n', 'utf8');
    let request;
    let subtitleContents = '';
    const youtube = {
      captions: {
        async insert(options) {
          request = options;
          for await (const chunk of options.media.body) subtitleContents += chunk.toString();
          return { data: { id: 'caption-track-id' } };
        }
      }
    };

    const response = await uploadYoutubeCaptionTrack(youtube, {
      root,
      captionPath: 'clip.srt',
      videoId: 'video-id',
      language: 'bn'
    });

    assert.equal(response.data.id, 'caption-track-id');
    assert.deepEqual(request.part, ['snippet']);
    assert.deepEqual(request.requestBody.snippet, {
      videoId: 'video-id',
      language: 'bn',
      name: 'Generated captions',
      isDraft: false
    });
    assert.equal(request.media.mimeType, 'application/octet-stream');
    assert.match(subtitleContents, /Hello/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('caption upload rejects paths outside the app directory', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'chronicai-youtube-caption-path-test-'));
  try {
    await assert.rejects(
      uploadYoutubeCaptionTrack({ captions: { insert() {} } }, {
        root,
        captionPath: '..\\outside.srt',
        videoId: 'video-id',
        language: 'en'
      }),
      /Caption file path is invalid/
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('caption conflict responses are recognized as already-existing tracks', () => {
  assert.equal(isYoutubeCaptionAlreadyExists({ code: 409 }), true);
  assert.equal(isYoutubeCaptionAlreadyExists({ message: 'captionExists' }), true);
  assert.equal(isYoutubeCaptionAlreadyExists({ code: 403 }), false);
});
