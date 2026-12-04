// The text of the Windows notification for a failed log backup.

const path = require( 'path' );

/** Windows cuts off the text of a notification from the tray after this. */
const maxContentLength = 255;

/**
 * @returns {{ title: string, content: string }} The text of the notification.
 *
 * @param {import('./data/models/common').LogMaintenanceHistory} entry The backup, with at least one log that failed.
 */
function backupFailureText( entry ) {
    const failed = entry.logs.filter( l => l.error != null );
    const names = failed.map( l => path.basename( l.source ?? '' ) ).filter( name => name.length > 0 );
    const errors = new Set( failed.map( l => l.error ) );

    const what = failed.length === 1 && names.length === 1 ? `${names[ 0 ]} couldn't be archived.` :
        names.length > 0 ? `${failed.length} logs couldn't be archived.` :
        'The backup stopped.';
    // Logs can fail for different reasons, which the history has.
    const why = errors.size === 1 ? [ ...errors ][ 0 ] : 'Click here for the reasons.';
    const content = `${what} Nothing was lost. ${why}`;

    return {
        title: 'Log backup failed',
        content: content.length > maxContentLength ? `${content.slice( 0, maxContentLength - 1 )}…` : content,
    };
}

module.exports = { backupFailureText };
