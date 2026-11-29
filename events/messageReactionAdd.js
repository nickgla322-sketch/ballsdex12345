module.exports = {
  name: 'messageReactionAdd',

  async execute(reaction, user, client) {
    try {
      const { handleLoanReaction } = require('../utils/loanManager');
      await handleLoanReaction(reaction, user, client);
    } catch (error) {
      console.error('Error handling loan-channel reaction:', error);
    }
  },
};
