const deletedMessageLogger = require('../utils/deletedMessageLogger');

module.exports = {
  name: 'messageDelete',
  async execute(message, client) {
    await deletedMessageLogger.logDeletedMessage(message, client);
  },
};
