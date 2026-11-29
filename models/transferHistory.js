const mongoose = require('mongoose');

const transferHistorySchema = new mongoose.Schema({
  guildId: { type: String, required: true, index: true },
  playerId: { type: String, required: true, index: true },
  teamRoleId: { type: String, required: true },
  teamName: { type: String, default: 'Unknown team' },
  signedBy: { type: String, default: null },
  startedAt: { type: Date, required: true },
  endedAt: { type: Date, default: null },
  source: { type: String, enum: ['discord_log', 'live', 'baseline'], default: 'live' },
}, { timestamps: true });

transferHistorySchema.index({ guildId: 1, playerId: 1, startedAt: 1 });

module.exports = mongoose.model('TransferHistory', transferHistorySchema);
