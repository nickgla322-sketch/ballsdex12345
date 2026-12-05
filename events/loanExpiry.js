module.exports = {
  name: 'clientReady',
  once: true,

  async execute(client) {
    const { expirePendingLoanOffers, recoverInterruptedLoanActivations } = require('../utils/loanManager');
    try {
      await recoverInterruptedLoanActivations(client);
    } catch (error) {
      console.error('Loan restart recovery failed:', error);
    }
    const sweep = () => expirePendingLoanOffers(client).catch(error => {
      console.error('Loan expiry sweep failed:', error);
    });
    await sweep();
    setInterval(sweep, 60 * 1000);
  },
};
