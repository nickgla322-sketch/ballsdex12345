module.exports = {
  name: 'clientReady',
  once: true,

  async execute(client) {
    const { expirePendingLoanOffers } = require('../utils/loanManager');
    const sweep = () => expirePendingLoanOffers(client).catch(error => {
      console.error('Loan expiry sweep failed:', error);
    });
    await sweep();
    setInterval(sweep, 60 * 1000);
  },
};
