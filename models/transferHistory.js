const mongoose = require('mongoose');

const transferHistorySchema = new mongoose.Schema({
  guildId: { type: String, required: true, index: true },
  playerId: { type: String, required: true, index: true },
  teamRoleId: { type: String, required: true },
  teamName: { type: String, default: 'Unknown team' },
  previousTeamRoleId: { type: String, default: null },
  previousTeamName: { type: String, default: null },
  signedBy: { type: String, default: null },
  startedAt: { type: Date, required: true },
  endedAt: { type: Date, default: null },
  source: { type: String, enum: ['discord_log', 'live', 'baseline'], default: 'live' },
  eventType: { type: String, enum: ['team', 'loan'], default: 'team', index: true },
  loanId: { type: String, default: null, index: true },
  originTeamRoleId: { type: String, default: null },
  originTeamName: { type: String, default: null },
  destinationTeamRoleId: { type: String, default: null },
  destinationTeamName: { type: String, default: null },
  durationWeeks: { type: Number, default: null },
  initiatedBy: { type: String, default: null },
  returnedAt: { type: Date, default: null },
}, { timestamps: true });

transferHistorySchema.index({ guildId: 1, playerId: 1, startedAt: 1 });

module.exports = mongoose.model('TransferHistory', transferHistorySchema);
