const mongoose = require('mongoose');

const gameweekStateSchema = new mongoose.Schema({
  guildId: { type: String, required: true, unique: true },
  currentGameweek: { type: Number, default: 0 },
  loansEnabled: { type: Boolean, default: false },
  completionPending: { type: Boolean, default: false },
  updatedBy: { type: String, default: null },
}, { timestamps: true });

module.exports = mongoose.models.GameweekState || mongoose.model('GameweekState', gameweekStateSchema);
