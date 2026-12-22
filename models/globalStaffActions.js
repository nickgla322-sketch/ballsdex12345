const mongoose = require('mongoose');

const globalStaffActionSchema = new mongoose.Schema({
  guildId: { type: String, required: true, unique: true },
  count: { type: Number, default: 0 },
  blockedUntil: { type: Date, default: null },
}, { timestamps: true });

module.exports = mongoose.model('GlobalStaffAction', globalStaffActionSchema);
