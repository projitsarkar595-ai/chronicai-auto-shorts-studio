import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveClipYoutubeChannelId, resolveDefaultYoutubeChannelId, youtubeChannelSummary } from '../backend/youtube-accounts.js';

test('YouTube channel summary exposes only public channel metadata', () => {
  assert.deepEqual(youtubeChannelSummary({
    id: 'channel-1',
    snippet: { title: 'Creator', customUrl: '@creator' },
    tokens: { refresh_token: 'private' }
  }), {
    id: 'channel-1',
    title: 'Creator',
    customUrl: '@creator'
  });
  assert.equal(youtubeChannelSummary({ snippet: { title: 'Missing ID' } }), null);
});

test('default YouTube channel prefers the saved connected channel and falls back safely', () => {
  const accounts = new Map([['channel-1', {}], ['channel-2', {}]]);
  assert.equal(resolveDefaultYoutubeChannelId(accounts, 'channel-2'), 'channel-2');
  assert.equal(resolveDefaultYoutubeChannelId(accounts, 'removed-channel'), 'channel-1');
  assert.equal(resolveDefaultYoutubeChannelId(new Map(), 'channel-1'), null);
});

test('clip destination overrides the default and does not fall back when its channel is disconnected', () => {
  const accounts = new Map([['channel-1', {}], ['channel-2', {}]]);
  assert.equal(resolveClipYoutubeChannelId(accounts, 'channel-2', 'channel-1'), 'channel-2');
  assert.equal(resolveClipYoutubeChannelId(accounts, null, 'channel-2'), 'channel-2');
  assert.equal(resolveClipYoutubeChannelId(accounts, 'disconnected-channel', 'channel-1'), null);
});
