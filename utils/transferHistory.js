const TransferHistory = require('../models/transferHistory');
const TransferHistoryMigration = require('../models/transferHistoryMigration');
const Teams = require('../models/teams');
const LOG_CHANNEL_ID = '1374495742151884810';

function mentionId(value, role = false) {
  if (!value) return null;
  const match = String(value).match(role ? /<@&(\d+)>/ : /<@!?(\d+)>/);
  return match ? match[1] : null;
}

function fieldValue(fields, name) {
  const field = (fields || []).find(item => item.name === name);
  return field?.value || '';
}

function parseLogEmbed(embed, message) {
  const title = embed.title || '';
  const fields = embed.fields || [];
  const teamRoleId = mentionId(fieldValue(fields, 'Team'), true);
  if (!teamRoleId) return null;

  const timestamp = embed.timestamp || message.createdAt?.toISOString();
  const at = timestamp ? new Date(timestamp) : null;
  if (!at || Number.isNaN(at.getTime())) return null;

  if (title === 'Player Signed' || title === 'Staff Appointment') {
    const playerId = mentionId(fieldValue(fields, title === 'Player Signed' ? 'Signed Player' : 'Appointed User'));
    const signedBy = mentionId(fieldValue(fields, title === 'Player Signed' ? 'Signed By' : 'Appointed By'));
    if (!playerId) return null;
    return { type: 'sign', playerId, teamRoleId, teamName: fieldValue(fields, 'Team').replace(/<@&\d+>/g, '').trim() || 'Unknown team', signedBy, at };
  }

  if (title === 'Player Released' || title === 'Forced Signing Reported') {
    const playerId = mentionId(fieldValue(fields, title === 'Player Released' ? 'Released Player' : 'Player Removed'));
    if (!playerId) return null;
    return { type: 'release', playerId, teamRoleId, at };
  }

  return null;
}

async function backfillFromDiscordLogs(guild, client) {
  const migration = await TransferHistoryMigration.findOne({ guildId: guild.id }).lean();
  if (migration?.backfilledAt) return;

  const channel = await client.channels.fetch(LOG_CHANNEL_ID).catch(() => null);
  if (!channel?.isTextBased() || !channel.messages?.fetch) {
    throw new Error('Transfer history log channel is unavailable or bot lacks message-history access.');
  }

  const messages = [];
  let before;
  while (true) {
    const batch = await channel.messages.fetch({ limit: 100, ...(before ? { before } : {}) });
    if (!batch.size) break;
    messages.push(...batch.values());
    before = batch.last().id;
    if (batch.size < 100) break;
  }

  const events = [];
  for (const message of messages) {
    for (const embed of message.embeds || []) {
      const event = parseLogEmbed(embed, message);
      if (event) events.push(event);
    }
  }
  const teams = await Teams.find().lean();
  const teamNames = new Map(teams.map(team => [team.roleId, team.name]));
  for (const event of events) {
    event.teamName = teamNames.get(event.teamRoleId) || 'Unknown team';
  }
  events.sort((a, b) => a.at - b.at);

  // If a previous attempt stopped partway through, rebuild only imported log
  // records so rerunning the migration cannot duplicate those records.
  await TransferHistory.deleteMany({ guildId: guild.id, source: 'discord_log' });
  const openByPlayer = new Map();
  const lastStintByPlayer = new Map();
  for (const event of events) {
    const open = openByPlayer.get(event.playerId);
    if (event.type === 'sign') {
      if (open) {
        await TransferHistory.updateOne(
          { _id: open._id, endedAt: null },
          { $set: { endedAt: event.at } }
        );
      }
      const previous = lastStintByPlayer.get(event.playerId);
      const isTransfer = previous && previous.teamRoleId !== event.teamRoleId;
      const record = await TransferHistory.create({
        guildId: guild.id,
        playerId: event.playerId,
        teamRoleId: event.teamRoleId,
        previousTeamRoleId: isTransfer ? previous.teamRoleId : null,
        previousTeamName: isTransfer ? previous.teamName : null,
        teamName: event.teamName || 'Unknown team',
        signedBy: event.signedBy || null,
        startedAt: event.at,
        endedAt: null,
        source: 'discord_log',
      });
      openByPlayer.set(event.playerId, record);
      lastStintByPlayer.set(event.playerId, { teamRoleId: event.teamRoleId, teamName: record.teamName });
    } else if (event.type === 'release') {
      const matching = open && open.teamRoleId === event.teamRoleId ? open : null;
      if (matching) {
        await TransferHistory.updateOne(
          { _id: matching._id, endedAt: null },
          { $set: { endedAt: event.at } }
        );
        openByPlayer.delete(event.playerId);
        lastStintByPlayer.set(event.playerId, { teamRoleId: matching.teamRoleId, teamName: matching.teamName });
      }
    }
  }

  await TransferHistoryMigration.updateOne(
    { guildId: guild.id },
    { $set: { backfilledAt: new Date(), scannedMessages: messages.length, importedEvents: events.length } },
    { upsert: true }
  );
}

async function recordTeamSigning({ guildId, playerId, team, signedBy }) {
  const current = await TransferHistory.findOne({ guildId, playerId, endedAt: null }).sort({ startedAt: -1 });
  if (current?.teamRoleId === team.roleId) return current;

  if (current) {
    current.endedAt = new Date();
    await current.save();
  }

  // Link this signing to the most recent previous club, with no time limit.
  const previous = await TransferHistory.findOne({
    guildId,
    playerId,
    eventType: 'team',
    endedAt: { $ne: null },
  }).sort({ endedAt: -1, startedAt: -1 }).lean();
  const isTransfer = previous && previous.teamRoleId !== team.roleId;

  return TransferHistory.create({
    guildId,
    playerId,
    teamRoleId: team.roleId,
    previousTeamRoleId: isTransfer ? previous.teamRoleId : null,
    previousTeamName: isTransfer ? previous.teamName : null,
    teamName: team.name || 'Unknown team',
    signedBy: signedBy || null,
    startedAt: new Date(),
    endedAt: null,
    source: 'live',
  });
}

async function recordTeamLoan({ guildId, playerId, loan }) {
  return TransferHistory.findOneAndUpdate(
    { guildId, playerId, loanId: loan._id.toString(), eventType: 'loan' },
    {
      $setOnInsert: {
        guildId,
        playerId,
        teamRoleId: loan.destinationTeamRoleId,
        teamName: loan.destinationTeamName || 'Unknown team',
        signedBy: loan.initiatedBy || null,
        startedAt: loan.activatedAt || new Date(),
        endedAt: null,
        source: 'live',
        eventType: 'loan',
        loanId: loan._id.toString(),
        originTeamRoleId: loan.originTeamRoleId,
        originTeamName: loan.originTeamName || 'Unknown team',
        destinationTeamRoleId: loan.destinationTeamRoleId,
        destinationTeamName: loan.destinationTeamName || 'Unknown team',
        durationWeeks: loan.durationWeeks,
        initiatedBy: loan.initiatedBy || null,
      },
    },
    { new: true, upsert: true }
  );
}

async function completeTeamLoan({ guildId, playerId, loanId, returnedAt = new Date() }) {
  return TransferHistory.findOneAndUpdate(
    { guildId, playerId, loanId: loanId.toString(), eventType: 'loan' },
    { $set: { endedAt: returnedAt, returnedAt } },
    { new: true }
  );
}

async function recordTeamRelease({ guildId, playerId, teamRoleId }) {
  const current = await TransferHistory.findOne({ guildId, playerId, teamRoleId, endedAt: null }).sort({ startedAt: -1 });
  if (!current) return null;
  current.endedAt = new Date();
  await current.save();
  return current;
}

async function ensureCurrentTeamStint({ guildId, playerId, team }) {
  const current = await TransferHistory.findOne({ guildId, playerId, endedAt: null }).sort({ startedAt: -1 });
  if (current?.teamRoleId === team.roleId) return current;

  if (current) {
    current.endedAt = new Date();
    await current.save();
  }

  return TransferHistory.create({
    guildId,
    playerId,
    teamRoleId: team.roleId,
    teamName: team.name || 'Unknown team',
    signedBy: null,
    startedAt: new Date(),
    endedAt: null,
    source: 'baseline',
  });
}

module.exports = {
  backfillFromDiscordLogs,
  recordTeamSigning,
  recordTeamRelease,
  recordTeamLoan,
  completeTeamLoan,
  ensureCurrentTeamStint,
};
