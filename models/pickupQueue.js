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
  twoPlayerPingSent: { type: Boolean, default: false },
  fourPlayerPingSent: { type: Boolean, default: false },
  status: { type: String, enum: ['waiting', 'high_rank', 'host_vote', 'active'], default: 'waiting', index: true },
  entries: { type: [pickupEntrySchema], default: [] },
  positionCounts: {
    Attacker: { type: Number, default: 0 },
    Midfielder: { type: Number, default: 0 },
    Defender: { type: Number, default: 0 },
    GK: { type: Number, default: 0 },
  },
  activityLogs: {
    type: [{ userId: { type: String, required: true }, action: { type: String, enum: ['joined', 'left'], required: true }, position: { type: String, required: true }, timestamp: { type: Date, default: Date.now } }],
    default: [],
  },
  lastActivityAt: { type: Date, default: Date.now },
  teams: { type: [pickupTeamSchema], default: [] },
  threadId: { type: String, default: null },
  hostingMessageId: { type: String, default: null },
  hostVoteMessageId: { type: String, default: null },
  threadCreatedAt: { type: Date, default: null },
  highRankDeadlineAt: { type: Date, default: null },
  activeStatusMessageId: { type: String, default: null },
  hostUserId: { type: String, default: null },
  hostIsHighRank: { type: Boolean, default: false },
  failedHostUserIds: { type: [String], default: [] },
  hostLinkDeadlineAt: { type: Date, default: null },
  hostAnnouncementMessageId: { type: String, default: null },
  hostTimeoutMessageId: { type: String, default: null },
  hostReminderSentAt: { type: Date, default: null },
  hostCheckReminderAt: { type: Date, default: null },
  hostCheckReminderMessageId: { type: String, default: null },
  hostLinkReceivedAt: { type: Date, default: null },
  hostReminderMessageId: { type: String, default: null },
  hostYesVotes: { type: [String], default: [] },
  hostPollWinner: { type: String, enum: ['yes', 'no', null], default: null },
  hostReadyMessageId: { type: String, default: null },
  hostReadyAt: { type: Date, default: null },
  gameStartedVotes: { type: [String], default: [] },
  gameEndedVotes: { type: [String], default: [] },
  gameEndedPromptMessageId: { type: String, default: null },
  gameNeverStartedVotes: { type: [String], default: [] },
  gameDecisionReminderAt: { type: Date, default: null },
  gameDecisionReminderMessageId: { type: String, default: null },
  threadCloseAt: { type: Date, default: null },
  noHostVotes: { type: [String], default: [] },
}, { timestamps: true });

module.exports = mongoose.models.PickupQueue ||
  mongoose.model('PickupQueue', pickupQueueSchema);
