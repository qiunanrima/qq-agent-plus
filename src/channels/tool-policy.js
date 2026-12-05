// Common Agent capabilities. Protocol-specific writes stay in their adapter.
export const COMMON_CHAT_TOOLS = new Set([
  'search_history',
  'send_message', 'finish', 'get_recent_messages', 'get_message_detail',
  'get_message_images',
  'persona_background_lookup',
  'search_web', 'fetch_url', 'knowledge_search', 'meme_lookup',
  'skill_list', 'skill_use', 'antigravity_quota'
]);
