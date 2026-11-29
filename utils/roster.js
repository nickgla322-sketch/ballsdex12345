const getGuildMembers = require('./getGuildMembers');
const PlayerLoan = require('../models/playerLoan');

const ROSTER_MAX = 16;
const activeTeams = new Set();

/**
 * Runs a roster-adding action only if the team has room.
 * The shared lock prevents /sign and /appoint from exceeding the cap
 * when both commands are used at nearly the same time.
 */
async function withRosterSlot(guild, teamRoleId, action, options = {}) {
  if (activeTeams.has(teamRoleId)) {
    return { ok: false, busy: true };
  }

  activeTeams.add(teamRoleId);

  try {
    await getGuildMembers(guild);

    const role = await guild.roles.fetch(teamRoleId);

    if (!role) {
      throw new Error(`Team role ${teamRoleId} could not be found.`);
    }

    const currentCount = role.members.size;
    // Active outgoing loans reserve a place so the player can always return.
    const reservationQuery = {
      guildId: guild.id,
      originTeamRoleId: teamRoleId,
      status: { $in: ['active', 'activating'] },
    };
    if (options.excludeLoanId) reservationQuery._id = { $ne: options.excludeLoanId };
    const reservedSlots = await PlayerLoan.countDocuments(reservationQuery);

    if (currentCount + reservedSlots >= ROSTER_MAX) {
      return { ok: false, full: true, count: currentCount, reservedSlots };
    }

    await action();

    const updatedRole = guild.roles.cache.get(teamRoleId) || role;

    return {
      ok: true,
      count: updatedRole.members.size,
      max: ROSTER_MAX,
    };
  } finally {
    activeTeams.delete(teamRoleId);
  }
}

async function getRosterCount(guild, teamRoleId, excludeLoanId) {
  await getGuildMembers(guild);
  const role = await guild.roles.fetch(teamRoleId);
  if (!role) throw new Error(`Team role ${teamRoleId} could not be found.`);
  const outgoingQuery = {
    guildId: guild.id,
    originTeamRoleId: teamRoleId,
    status: { $in: ['active', 'activating'] },
  };
  if (excludeLoanId) outgoingQuery._id = { $ne: excludeLoanId };
  const outgoingLoans = await PlayerLoan.countDocuments(outgoingQuery);
  return role.members.size + outgoingLoans;
}

module.exports = {
  ROSTER_MAX,
  withRosterSlot,
  getRosterCount,
};
