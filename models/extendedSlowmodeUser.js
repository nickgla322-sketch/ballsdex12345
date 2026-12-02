const mongoose = require('mongoose');

const extendedSlowmodeUserSchema = new mongoose.Schema({
  guildId: { type: String, required: true },
  channelId: { type: String, required: true },
  userId: { type: String, required: true },
  lastMessageAt: { type: Date, required: true, default: Date.now },
});

extendedSlowmodeUserSchema.index(
  { guildId: 1, channelId: 1, userId: 1 },
  { unique: true },
);

module.exports = mongoose.model('ExtendedSlowmodeUser', extendedSlowmodeUserSchema);
