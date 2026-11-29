const mongoose = require('mongoose');

const transferHistoryMigrationSchema = new mongoose.Schema({
  guildId: { type: String, required: true, unique: true },
  backfilledAt: { type: Date, default: null },
  scannedMessages: { type: Number, default: 0 },
  importedEvents: { type: Number, default: 0 },
}, { timestamps: true });

module.exports = mongoose.model('TransferHistoryMigration', transferHistoryMigrationSchema);
