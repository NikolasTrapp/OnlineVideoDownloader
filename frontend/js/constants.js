export const ASSET_VERSION = "10";
export const LEGACY_STORAGE_KEY = "ovd_config_v1";
export const SESSION_STORAGE_KEY = "ovd_session_v2";
export const VAULT_STORAGE_KEY = "ovd_vault_v2";
export const HISTORY_KEY = "ovd_history_v1";
export const LANG_KEY = "ovd_lang_v1";
export const SUPPORTED_LANGS = ["en", "pt-BR"];
export const DEFAULT_LANG = "en";
export const MAX_HISTORY_ITEMS = 5;
export const POLL_INTERVAL_MS = 2000;
export const MAX_POLL_TIME_MS = 6 * 60 * 1000;
export const MAX_SHARE_FILE_BYTES = 150 * 1024 * 1024;
export const MAX_PRELOAD_SHARE_BYTES = 100 * 1024 * 1024;
export const MIN_PASSPHRASE_LENGTH = 6;
export const PBKDF2_ITERATIONS = 210000;
export const YT_ID_RE = /^[A-Za-z0-9_-]{11}$/;

export const ALLOWED_HOSTNAMES = new Set([
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "music.youtube.com",
  "youtu.be",
  "www.youtu.be",
  "instagram.com",
  "www.instagram.com",
  "m.instagram.com",
  "tiktok.com",
  "www.tiktok.com",
  "m.tiktok.com",
  "vm.tiktok.com",
  "vt.tiktok.com",
  "x.com",
  "www.x.com",
  "mobile.x.com",
  "twitter.com",
  "www.twitter.com",
  "mobile.twitter.com",
  "reddit.com",
  "www.reddit.com",
  "old.reddit.com",
  "m.reddit.com",
  "v.redd.it",
  "redd.it",
  "vimeo.com",
  "www.vimeo.com",
  "player.vimeo.com",
  "soundcloud.com",
  "www.soundcloud.com",
  "m.soundcloud.com",
  "on.soundcloud.com",
]);

export const PLATFORM_NAMES = {
  youtube: "YouTube",
  instagram: "Instagram",
  tiktok: "TikTok",
  x: "X",
  reddit: "Reddit",
  vimeo: "Vimeo",
  soundcloud: "SoundCloud",
};
