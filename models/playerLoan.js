const mongoose = require('mongoose');

const playerLoanSchema = new mongoose.Schema({
  guildId: { type: String, required: true, index: true },
  playerId: { type: String, required: true, index: true },
  playerName: { type: String, default: null },
  originTeamRoleId: { type: String, required: true },
  originTeamName: { type: String, required: true },
  destinationTeamRoleId: { type: String, required: true },
  destinationTeamName: { type: String, required: true },
  initiatedBy: { type: String, required: true },
  destinationChairmanId: { type: String, required: true },
  loansChannelMessageId: { type: String, default: null },
  loansChannelId: { type: String, default: null },
  playerDmMessageId: { type: String, default: null },
  playerDmChannelId: { type: String, default: null },
  chairmanDmMessageId: { type: String, default: null },
  chairmanDmChannelId: { type: String, default: null },
  durationWeeks: { type: Number, required: true, min: 1, max: 3 },
  playerAccepted: { type: Boolean, default: false },
  chairmanAccepted: { type: Boolean, default: false },
  declinedBy: { type: String, default: null },
  status: {
    type: String,
    enum: ['pending', 'activating', 'active', 'completed', 'cancelled', 'declined', 'expired', 'failed'],
    default: 'pending',
    index: true,
  },
  expiresAt: { type: Date, required: true, index: true },
  activatedAt: { type: Date, default: null },
  startedGameweek: { type: Number, default: null },
  returnedAt: { type: Date, default: null },
  cancelledBy: { type: String, default: null },
}, { timestamps: true });

playerLoanSchema.index(
  { guildId: 1, playerId: 1, status: 1 },
  { name: 'player_active_loan_lookup' }
);

module.exports = mongoose.models.PlayerLoan || mongoose.model('PlayerLoan', playerLoanSchema);
