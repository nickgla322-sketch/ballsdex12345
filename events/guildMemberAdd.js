const DepartedMembers = require('../models/departedMembers');
const Teams = require('../models/teams');
const Staffs = require('../models/staffs');
const PlayerLoan = require('../models/playerLoan');

function getStaffRoleId(position) {
  switch (position) {
    case 'assistant': return '1374495166651437169';
    case 'manager': return '1374495160632610918';
    case 'chairman': return '1374495155310297099';
    default: return null;
  }
}

module.exports = {
  name: 'guildMemberAdd',

  async execute(member) {
    try {
      const [departed, activeLoan] = await Promise.all([
        DepartedMembers.findOne({ guildId: member.guild.id, userId: member.id }),
        PlayerLoan.findOne({ guildId: member.guild.id, playerId: member.id, status: 'active' }).sort({ activatedAt: -1 }),
      ]);

      // The loan record remains active while the player is outside the server.
      // It is the source of truth for their team when they rejoin.
      const savedMemberships = departed?.memberships || [];
      const membershipsToRestore = activeLoan
        ? savedMemberships.filter(entry => entry.teamRoleId === activeLoan.destinationTeamRoleId)
        : savedMemberships;
      if (activeLoan && !membershipsToRestore.some(entry => entry.teamRoleId === activeLoan.destinationTeamRoleId)) {
        membershipsToRestore.push({
          teamRoleId: activeLoan.destinationTeamRoleId,
          teamName: activeLoan.destinationTeamName,
          staffRoleId: null,
          position: null,
        });
      }
      if (!membershipsToRestore.length) return;

      const teamRoleIds = [...new Set([
        ...membershipsToRestore.map(entry => entry.teamRoleId),
        ...(activeLoan ? [activeLoan.originTeamRoleId] : []),
      ])];
      const [teams, staffEntries] = await Promise.all([
        Teams.find({ roleId: { $in: teamRoleIds } }),
        Staffs.find({ userId: member.id, teamRoleId: { $in: teamRoleIds } }),
      ]);

      const teamsByRole = new Map(teams.map(team => [team.roleId, team]));
      const staffByTeam = new Map(staffEntries.map(entry => [entry.teamRoleId, entry]));
      let restoreSucceeded = true;

      // Remove the old club role before restoring the loan destination. The
      // loan duration and startedGameweek remain untouched in PlayerLoan, so
      // gameweek completion continues counting normally while the player is away.
      if (activeLoan && member.roles.cache.has(activeLoan.originTeamRoleId)) {
        try {
          await member.roles.remove(activeLoan.originTeamRoleId, 'Player is still on an active loan after rejoining');
        } catch (error) {
          restoreSucceeded = false;
          console.error(`Failed to remove origin team role for loaned player ${member.id}:`, error);
        }
      }

      for (const saved of membershipsToRestore) {
        const team = teamsByRole.get(saved.teamRoleId);

        // Do not restore roles for teams that have since been removed.
        if (!team) continue;

        try {
          if (!member.roles.cache.has(team.roleId)) {
            await member.roles.add(team.roleId, 'Restoring saved team membership after rejoining');
          }

          // Restore a staff role only when the current staff record still exists.
          const currentStaff = staffByTeam.get(team.roleId);
          if (
            saved.position &&
            currentStaff &&
            currentStaff.position === saved.position
          ) {
            const staffRoleId = getStaffRoleId(saved.position);
            if (
              staffRoleId &&
              saved.staffRoleId === staffRoleId &&
              !member.roles.cache.has(staffRoleId)
            ) {
              await member.roles.add(staffRoleId, 'Restoring saved team staff position after rejoining');
            }
          }
        } catch (error) {
          restoreSucceeded = false;
          console.error(`Failed to restore team roles for ${member.id} in ${team.name}:`, error);
        }
      }

      // Only clear the saved record after every attempted role restore succeeds.
      if (restoreSucceeded && departed) {
        await DepartedMembers.deleteOne({
          guildId: member.guild.id,
          userId: member.id,
        });
      }
    } catch (error) {
      console.error('Error restoring departed team member roles:', error);
    }
  },
};
