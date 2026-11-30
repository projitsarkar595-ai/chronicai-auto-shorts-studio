export function youtubeChannelSummary(channel) {
  if (!channel || typeof channel.id !== 'string' || !channel.id.trim()) return null;
  const snippet = channel.snippet || {};
  return {
    id: channel.id,
    title: typeof snippet.title === 'string' && snippet.title.trim() ? snippet.title.trim() : 'YouTube channel',
    customUrl: typeof snippet.customUrl === 'string' ? snippet.customUrl : ''
  };
}

export function resolveDefaultYoutubeChannelId(accounts, savedChannelId) {
  if (savedChannelId && accounts.has(savedChannelId)) return savedChannelId;
  return accounts.keys().next().value || null;
}

export function resolveClipYoutubeChannelId(accounts, assignedChannelId, defaultChannelId) {
  if (assignedChannelId) return accounts.has(assignedChannelId) ? assignedChannelId : null;
  return resolveDefaultYoutubeChannelId(accounts, defaultChannelId);
}
