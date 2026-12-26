// Shared with BeatTempo.swift. Run npm run tempo after editing these settings.
'use strict';

globalThis.tracklisterTempo = {
  dance: [95, 190],
  other: [80, 160],
  danceWords: ['dance', 'electro', 'house', 'techno', 'trance', 'drum', 'jungle', 'break', 'garage', 'hardcore', 'dubstep', 'bass'],
  // These take precedence even when the song is also classified as dance music.
  otherWords: ['hip-hop', 'hip hop', 'rap', 'r&b', 'reggae', 'dancehall', 'downtempo', 'ambient', 'lounge', 'chill'],
  tolerance: 0.02,
};
