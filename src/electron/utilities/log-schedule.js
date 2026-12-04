// Works out when scheduled log backups are due, from the log maintenance rules.

const cronParser = require( 'cron-parser' );
const { LogMaintenancePlanTypes, ScheduledTask } = require( '../data/models/common' );

/**
 * The selected weekdays (0 is Sunday). Older settings may hold a single day or a
 * range instead of a list.
 *
 * @returns {number[]}
 *
 * @param {undefined | null | number | number[] | { start: number, end: number }} dayOfWeek The setting.
 */
function selectedDays( dayOfWeek ) {
    if ( Array.isArray( dayOfWeek ) ) {
        return dayOfWeek;
    }
    if ( typeof dayOfWeek === 'number' ) {
        return [ dayOfWeek ];
    }
    if ( dayOfWeek?.start != null && dayOfWeek.end != null ) {
        return [ 0, 1, 2, 3, 4, 5, 6 ].filter( day => day >= dayOfWeek.start && day <= dayOfWeek.end );
    }
    return [];
}

/**
 * The cron schedule for log backups, or null if they aren't on a schedule:
 * maintenance is off, it's by size, or no weekday is selected.
 *
 * @returns {string | null}
 *
 * @param {import('../data/models/common').LogMaintenanceRules | null | undefined} rules The log maintenance rules.
 */
function logBackupSchedule( rules ) {
    if ( rules?.enableLogFileMaintenance !== true || rules.maintenancePlan !== LogMaintenancePlanTypes.BySchedule || rules.logSchedule == null ) {
        return null;
    }

    const dayOfWeek = selectedDays( rules.logSchedule.dayOfWeek );
    if ( dayOfWeek.length === 0 ) {
        // An empty list would otherwise mean every day.
        return null;
    }

    return Object.assign( new ScheduledTask(), rules.logSchedule, { dayOfWeek } ).toCronSchedule();
}

/**
 * The latest scheduled time that has passed.
 *
 * @returns {Date}
 *
 * @param {string} schedule The cron schedule.
 * @param {Date} now The current time.
 */
function lastScheduledTime( schedule, now ) {
    return cronParser.parseExpression( schedule, { currentDate: now } ).prev().toDate();
}

module.exports = { logBackupSchedule, lastScheduledTime };
