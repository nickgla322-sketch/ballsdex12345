const mongoose = require('mongoose');

const deletedMessageSnapshotSchema = new mongoose.Schema({
  messageId: { type: String, required: true, unique: true, index: true },
  channelId: { type: String, required: true, index: true },
  guildId: { type: String, default: null },
  authorId: { type: String, required: true },
  authorTag: { type: String, default: 'Unknown user' },
  content: { type: String, default: '' },
  attachments: { type: [mongoose.Schema.Types.Mixed], default: [] },
  embeds: { type: [mongoose.Schema.Types.Mixed], default: [] },
  createdAt: { type: Date, default: Date.now }
}, { timestamps: true });

module.exports = mongoose.models.DeletedMessageSnapshot
  || mongoose.model('DeletedMessageSnapshot', deletedMessageSnapshotSchema);
