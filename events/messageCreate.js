const pickupManager = require('../utils/pickupManager');
const deletedMessageLogger = require('../utils/deletedMessageLogger');

module.exports = {
  name: 'messageCreate',
  async execute(message) {
    try {
      await deletedMessageLogger.saveMessage(message);
    } catch (error) {
      console.error('Deleted-message snapshot handler failed:', error);
    }

    try {
      await pickupManager.handleMessage(message);
    } catch (error) {
      console.error('Pickup message handler failed:', error);
    }
  },
};
