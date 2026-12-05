const mongoose = require('mongoose');

const pickupEntrySchema = new mongoose.Schema({
  userId: { type: String, required: true },
  username: { type: String, required: true },
  position: { type: String, enum: ['Attacker', 'Midfielder', 'Defender', 'GK'], required: true },
  joinedAt: { type: Date, default: Date.now },
}, { _id: false });

const pickupTeamSchema = new mongoose.Schema({
  teamNumber: { type: Number, enum: [1, 2], required: true },
  entries: { type: [pickupEntrySchema], default: [] },
}, { _id: false });

const pickupQueueSchema = new mongoose.Schema({
  key: { type: String, default: 'main', index: true },
  guildId: { type: String, required: true, index: true },
  channelId: { type: String, required: true },
  queueMessageId: { type: String, default: null },
  status: { type: String, enum: ['waiting', 'high_rank', 'host_vote', 'active'], default: 'waiting', index: true },
  entries: { type: [pickupEntrySchema], default: [] },
  teams: { type: [pickupTeamSchema], default: [] },
  threadId: { type: String, default: null },
  hostingMessageId: { type: String, default: null },
  threadCreatedAt: { type: Date, default: null },
  highRankDeadlineAt: { type: Date, default: null },
  activeStatusMessageId: { type: String, default: null },
  hostUserId: { type: String, default: null },
  noHostVotes: { type: [String], default: [] },
}, { timestamps: true });

module.exports = mongoose.models.PickupQueue ||
  mongoose.model('PickupQueue', pickupQueueSchema);
