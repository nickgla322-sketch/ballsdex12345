const mongoose = require('mongoose');

const pickupEntrySchema = new mongoose.Schema({
  userId: { type: String, required: true },
  username: { type: String, required: true },
  position: {
    type: String,
    enum: ['Attacker', 'Midfielder', 'Defender', 'GK', 'Midfielder/Defender'],
    required: true,
  },
  joinedAt: { type: Date, default: Date.now },
}, { _id: false });

const pickupTeamSchema = new mongoose.Schema({
  teamNumber: { type: Number, enum: [1, 2], required: true },
  entries: { type: [pickupEntrySchema], default: [] },
}, { _id: false });

const pickupQueueSchema = new mongoose.Schema({
  guildId: { type: String, required: true, index: true },
  channelId: { type: String, required: true },
  messageId: { type: String, required: true, unique: true },
  createdBy: { type: String, required: true },
  status: {
    type: String,
    enum: ['open', 'completed', 'timed_out'],
    default: 'open',
    index: true,
  },
  entries: { type: [pickupEntrySchema], default: [] },
  teams: { type: [pickupTeamSchema], default: [] },
}, { timestamps: true });

pickupQueueSchema.index({ guildId: 1, messageId: 1 }, { unique: true });

module.exports = mongoose.models.PickupQueue ||
  mongoose.model('PickupQueue', pickupQueueSchema);
