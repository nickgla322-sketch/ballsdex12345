const mongoose = require('mongoose');

const extendedSlowmodeSchema = new mongoose.Schema({
  guildId: { type: String, required: true },
  channelId: { type: String, required: true },
  seconds: { type: Number, required: true, min: 21601, max: 86400 },
  updatedBy: { type: String, required: true },
}, { timestamps: true });

extendedSlowmodeSchema.index({ guildId: 1, channelId: 1 }, { unique: true });

module.exports = mongoose.model('ExtendedSlowmode', extendedSlowmodeSchema);
