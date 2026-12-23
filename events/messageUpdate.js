const deletedMessageLogger = require('../utils/deletedMessageLogger');

module.exports = {
  name: 'messageUpdate',
  async execute(oldMessage, newMessage) {
    await deletedMessageLogger.saveMessage(newMessage);
  },
};
