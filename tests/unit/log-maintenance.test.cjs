// Tests for deciding which logs to back up, renaming them out of the way, and
// picking up what earlier runs left behind.
// Everything happens in a temporary folder. The worker's code runs in this
// process instead of a utilityProcess, and Electron is replaced with a small stub.
const Module = require( 'module' );
const { EventEmitter } = require( 'events' );
const fs = require( 'fs' );
const os = require( 'os' );
const path = require( 'path' );

const { check, finish, abort } = require( '../lib/report.cjs' );

const appDir = path.resolve( __dirname, '../..' );
const tmp = fs.mkdtempSync( path.join( os.tmpdir(), 'nag-log-maintenance-' ) );

const electronStub = {
    app: { getPath: () => tmp, whenReady: () => new Promise( () => { } ) },
    ipcMain: { on() { }, once() { }, handle() { } },
    dialog: {},
};
const quiet = { info() { }, warn() { }, error() { } };
const load = Module._load;
Module._load = function ( r, ...a ) {
    if ( r === 'electron' ) return electronStub;
    if ( r === 'electron-log' ) return quiet;
    return load.call( this, r, ...a );
};

const AdmZip = require( path.join( appDir, 'node_modules/adm-zip' ) );
const { runJob } = require( path.join( appDir, 'src/electron/threads/log-archive-worker.js' ) );
const { LogArchiver } = require( path.join( appDir, 'src/electron/log-archiver.js' ) );
const { LogMaintenance, pendingLogPath, parseRenamedLog } = require( path.join( appDir, 'src/electron/log-maintenance.js' ) );
const { checkArchiveFolder } = require( path.join( appDir, 'src/electron/utilities/archive-folder.js' ) );
const { executeDataMigration } = require( path.join( appDir, 'src/electron/data/migrations/user-preferences-database-migration.js' ) );
const { backupFailureText } = require( path.join( appDir, 'src/electron/log-backup-notification.js' ) );
const { logBackupSchedule, lastScheduledTime } = require( path.join( appDir, 'src/electron/utilities/log-schedule.js' ) );
const UserPreferencesStore = require( path.join( appDir, 'src/electron/data/user-preferences.js' ) );

const mb = 1024 * 1024;
const bySize = maxLogFileSizeMb => ( { enableLogFileMaintenance: true, maintenancePlan: 0, maxLogFileSizeMb } );
const bySchedule = ( dayOfWeek, hour = 12 ) => ( { enableLogFileMaintenance: true, maintenancePlan: 1, maxLogFileSizeMb: 50, logSchedule: { second: 0, minute: 0, hour, dayOfWeek } } );
const off = { enableLogFileMaintenance: false, maintenancePlan: 0, maxLogFileSizeMb: 1 };
const seconds = date => Math.floor( date.getTime() / 1000 );

// Monday, 30 November 2026, 1 PM.
const monday = new Date( 2026, 10, 30, 13, 0, 0 );

/** Runs the worker's code in this process, in place of utilityProcess.fork. */
const fork = hooks => () => {
    const child = new EventEmitter();
    let exited = false;
    child.kill = () => {
        if ( !exited ) {
            exited = true;
            setImmediate( () => child.emit( 'exit', 0 ) );
        }
    };
    child.postMessage = ( { job } ) => {
        hooks.jobs.push( job );
        hooks.beforeJob?.();
        runJob( job, message => {
            if ( message.type === 'archived' ) hooks.onArchived?.( message );
            setImmediate( () => !exited && child.emit( 'message', message ) );
        } );
    };
    setImmediate( () => child.emit( 'spawn' ) );
    return child;
};

let count = 0;

/** A Logs folder with the named logs, and a LogMaintenance that looks after them. */
const setUp = ( { rules = off, logs = {}, unwatched = {}, last = null, now = monday } = {} ) => {
    const dir = path.join( tmp, `logs-${++count}` );
    fs.mkdirSync( dir );
    const file = name => path.join( dir, name );
    for ( const [ name, content ] of Object.entries( { ...logs, ...unwatched } ) ) {
        fs.writeFileSync( file( name ), typeof content === 'number' ? Buffer.alloc( content, 'x' ) : content );
    }

    const t = { dir, file, now, jobs: [], history: [], finished: [], notices: [], renamed: [], watched: Object.keys( logs ).map( file ) };
    t.preferences = {
        logMaintenanceRules: rules,
        lastScheduledLogBackup: last,
        everquestInstallFolder: null,
        addLogMaintenanceHistory: entry => t.history.push( entry ),
    };
    t.maintenance = new LogMaintenance( {
        preferences: t.preferences,
        archiver: new LogArchiver( { log: quiet, fork: fork( t ) } ),
        getLogFiles: () => t.watched,
        onRenamed: logFile => t.renamed.push( logFile ),
        onFinished: entry => t.finished.push( entry ),
        onFailed: entry => t.notices.push( entry ),
        log: quiet,
        now: () => t.now,
    } );
    t.files = () => fs.readdirSync( dir ).sort().join( ' ' );
    t.zipText = name => {
        const entries = new AdmZip( file( name ) ).getEntries();
        return `${entries.map( e => e.entryName ).join()}:${entries[ 0 ].getData().toString()}`;
    };
    return t;
};

( async () => {

    const at = seconds( monday );

    // --== Names ==--
    const names = setUp();
    const greggs = names.file( 'eqlog_Greggs_frostreaver.txt' );
    check( 'A log is renamed to a pending file in its own folder', pendingLogPath( greggs, monday ) === names.file( `eqlog_Greggs_frostreaver_${at}_pending.txt` ) );
    fs.writeFileSync( names.file( `eqlog_Greggs_frostreaver_${at}_pending.txt` ), 'an earlier run' );
    check( 'A pending file is never replaced by another', pendingLogPath( greggs, monday ) === names.file( `eqlog_Greggs_frostreaver_${at}_pending-2.txt` ) );

    const original = name => parseRenamedLog( name )?.entryName;
    check( 'A pending file gives back the log\'s name', original( `eqlog_Greggs_frostreaver_${at}_pending.txt` ) === 'eqlog_Greggs_frostreaver.txt' );
    check( 'A numbered pending file gives back the log\'s name', original( `eqlog_Greggs_frostreaver_${at}_pending-2.txt` ) === 'eqlog_Greggs_frostreaver.txt' );
    check( 'A pending Quarm log gives back the log\'s name', original( `eqlog_Greggs_pq.proj_${at}_pending.txt` ) === 'eqlog_Greggs_pq.proj.txt' );
    check( 'A pending file gives the time it was renamed', parseRenamedLog( `eqlog_Greggs_frostreaver_${at}_pending.txt` ).date.getTime() === at * 1000 );
    check( 'An old archive_ file gives back the log\'s name', original( 'archive_eqlog_Greggs_frostreaver.txt' ) === 'eqlog_Greggs_frostreaver.txt' );
    check( 'A log isn\'t a renamed log', original( 'eqlog_Greggs_frostreaver.txt' ) === undefined );
    check( 'A copy from the old scheduled backup isn\'t picked up', original( '-20261127_41761056archive_eqlog_Greggs_frostreaver.txt' ) === undefined );

    // --== Back up now ==--
    let t = setUp( {
        logs: { 'eqlog_A_x.txt': 'log a', 'eqlog_B_x.txt': 'log b', 'eqlog_Empty_x.txt': '' },
        unwatched: { 'eqlog_Other_x.txt': 'not in Nag', 'LogArchive.zip': 'old archive' },
    } );
    t.watched.push( t.file( 'eqlog_Missing_x.txt' ), t.file( 'EQLOG_A_X.TXT' ), null );
    let run = t.maintenance.backUpNow();
    check( 'A run counts as busy straight away', t.maintenance.isBusy );
    let r = await run;
    check( 'Back up now archives every watched log that isn\'t empty', r.archived.length === 2 && r.failed.length === 0, JSON.stringify( r.failed ) );
    check( 'Nag doesn\'t create the new logs, and leaves everything else alone', t.files() === [ 'LogArchive.zip', `eqlog_A_x_${at}_archived.zip`, `eqlog_B_x_${at}_archived.zip`, 'eqlog_Empty_x.txt', 'eqlog_Other_x.txt' ].sort().join( ' ' ), t.files() );
    check( 'The zip holds the log under its original name', t.zipText( `eqlog_A_x_${at}_archived.zip` ) === 'eqlog_A_x.txt:log a' );
    check( 'The watchers are told which logs were renamed', t.renamed.length === 2 && t.renamed[ 0 ] === t.file( 'eqlog_A_x.txt' ) );
    const [ kept ] = t.history;
    check( 'The run is in the history', t.history.length === 1 && kept.trigger === 'now' && kept.startedAt === monday.toISOString() && kept.endedAt === monday.toISOString() && kept.logs.length === 2, JSON.stringify( kept ) );
    check( 'The history has each log\'s own path, its zip and both sizes', JSON.stringify( kept.logs[ 0 ] ) === JSON.stringify( { source: t.file( 'eqlog_A_x.txt' ), output: t.file( `eqlog_A_x_${at}_archived.zip` ), size: 5, archivedSize: fs.statSync( t.file( `eqlog_A_x_${at}_archived.zip` ) ).size, error: null } ), JSON.stringify( kept.logs[ 0 ] ) );
    check( 'The settings screen is told', t.finished.length === 1 && t.finished[ 0 ] === kept );
    check( 'A backup that works gives no notification', t.notices.length === 0 );
    check( 'Afterwards it isn\'t busy', !t.maintenance.isBusy );

    r = await t.maintenance.backUpNow();
    check( 'With nothing to archive, no worker starts and nothing is recorded', r.archived.length === 0 && r.failed.length === 0 && t.jobs.length === 1 && t.history.length === 1 );

    // EverQuest writes again before the second run's turn.
    t = setUp( { logs: { 'eqlog_A_x.txt': 'first' } } );
    t.onArchived = () => { fs.writeFileSync( t.file( 'eqlog_A_x.txt' ), 'second' ); t.onArchived = null; };
    await Promise.all( [ t.maintenance.backUpNow(), t.maintenance.backUpNow() ] );
    check( 'Runs wait their turn, and the same second gives two zips', t.jobs.length === 2 && t.zipText( `eqlog_A_x_${at}_archived.zip` ).endsWith( ':first' ) && t.zipText( `eqlog_A_x_${at}_archived-2.zip` ).endsWith( ':second' ), t.files() );

    // --== By size ==--
    t = setUp( { rules: bySize( 1 ), logs: { 'eqlog_Big_x.txt': mb + 1, 'eqlog_Also_x.txt': mb + 2, 'eqlog_Small_x.txt': mb } } );
    check( 'A log at the limit isn\'t due', t.maintenance.checkSize( t.file( 'eqlog_Small_x.txt' ), mb ) === null );
    run = t.maintenance.checkSize( t.file( 'eqlog_Big_x.txt' ), mb + 1 );
    check( 'A log over the limit starts a run, without the EverQuest folder being set', run !== null );
    check( 'Another log over the limit doesn\'t start a second run', t.maintenance.checkSize( t.file( 'eqlog_Also_x.txt' ), mb + 2 ) === null );
    r = await run;
    check( 'The run archives every log over the limit', r.archived.length === 2 && fs.existsSync( t.file( 'eqlog_Small_x.txt' ) ) );
    check( 'The next log over the limit starts a run again', ( await t.maintenance.checkSize( t.file( 'eqlog_Big_x.txt' ), mb + 1 ) )?.archived.length === 0 );

    t = setUp( { rules: { ...bySize( 1 ), enableLogFileMaintenance: false }, logs: { 'eqlog_Big_x.txt': 2 * mb } } );
    check( 'With maintenance off, size doesn\'t matter', t.maintenance.checkSize( t.file( 'eqlog_Big_x.txt' ), 2 * mb ) === null );
    t = setUp( { rules: { ...bySchedule( [ 1 ] ), maxLogFileSizeMb: 1 }, logs: { 'eqlog_Big_x.txt': 2 * mb } } );
    check( 'On a schedule, size doesn\'t start a run', t.maintenance.checkSize( t.file( 'eqlog_Big_x.txt' ), 2 * mb ) === null );

    // --== Schedule ==--
    check( 'The schedule covers the selected days', logBackupSchedule( bySchedule( [ 1, 4 ] ) ) === '0 0 12 * * 1,4', logBackupSchedule( bySchedule( [ 1, 4 ] ) ) );
    check( 'No selected days means no schedule', logBackupSchedule( bySchedule( [] ) ) === null );
    check( 'Sunday alone is a schedule', logBackupSchedule( bySchedule( 0 ) ) === '0 0 12 * * 0' );
    check( 'A range of days is a schedule', logBackupSchedule( bySchedule( { start: 1, end: 3 } ) ) === '0 0 12 * * 1,2,3' );
    check( 'By size, there\'s no schedule', logBackupSchedule( bySize( 50 ) ) === null );
    check( 'The last scheduled time is the latest one that has passed', lastScheduledTime( '0 0 12 * * 1', monday ).getTime() === new Date( 2026, 10, 30, 12 ).getTime() );

    const weekAgo = new Date( 2026, 10, 23, 12 );
    const noon = new Date( 2026, 10, 30, 12 );
    t = setUp( { rules: bySchedule( [ 1 ] ), last: weekAgo, now: new Date( 2026, 10, 30, 11, 59 ), logs: { 'eqlog_Big_x.txt': 2 * mb, 'eqlog_Small_x.txt': 2 * mb - 1 } } );
    check( 'Before the scheduled time, nothing is due', t.maintenance.checkSchedule() === null );
    t.now = new Date( 2026, 10, 30, 12, 0, 20 );
    r = await t.maintenance.checkSchedule();
    check( 'At the scheduled time, logs of 2 MB or more are archived', r?.archived.length === 1 && path.basename( r.archived[ 0 ].output ).startsWith( 'eqlog_Big_x_' ) && fs.existsSync( t.file( 'eqlog_Small_x.txt' ) ) );
    check( 'The history says it was the schedule', t.history[ 0 ].trigger === 'schedule' );
    check( 'The scheduled time is remembered', t.preferences.lastScheduledLogBackup.getTime() === noon.getTime() );
    check( 'It only runs once', t.maintenance.checkSchedule() === null );

    t = setUp( { rules: bySchedule( [ 1 ] ), logs: { 'eqlog_Big_x.txt': 3 * mb } } );
    check( 'Without an earlier run, nothing has been missed', t.maintenance.checkSchedule() === null && t.preferences.lastScheduledLogBackup === monday );

    // The archive folder isn't there yet, such as a network drive just after Windows starts.
    const minutes = n => { t.now = new Date( t.now.getTime() + n * 60 * 1000 ); };
    const late = path.join( tmp, 'late' );
    t = setUp( { rules: { ...bySchedule( [ 1 ] ), destination: late }, last: weekAgo, logs: { 'eqlog_Big_x.txt': 3 * mb } } );
    r = await t.maintenance.runStartup();
    check( 'A scheduled backup that fails isn\'t counted as done', r.failed.length === 1 && t.preferences.lastScheduledLogBackup === weekAgo );
    minutes( 5 );
    check( 'It isn\'t tried again straight away', t.maintenance.checkSchedule() === null );
    fs.mkdirSync( late );
    minutes( 6 );
    // Not one of the logs that failed, so it waits for the next scheduled time.
    t.watched.push( t.file( 'eqlog_New_x.txt' ) );
    fs.writeFileSync( t.file( 'eqlog_New_x.txt' ), Buffer.alloc( 3 * mb, 'x' ) );
    run = t.maintenance.checkSchedule();
    check( 'A scheduled backup that\'s running isn\'t started twice', run !== null && t.maintenance.checkSchedule() === null );
    r = await run;
    check( 'It\'s tried again once the folder is back, for the logs that failed', r.archived.length === 1 && r.failed.length === 0 && fs.readdirSync( late ).join().startsWith( 'eqlog_Big_x_' ) && fs.existsSync( t.file( 'eqlog_New_x.txt' ) ) );
    minutes( 11 );
    check( 'After that, it\'s done', t.preferences.lastScheduledLogBackup.getTime() === noon.getTime() && t.maintenance.checkSchedule() === null );

    t = setUp( { rules: { ...bySchedule( [ 1 ] ), destination: path.join( tmp, 'not coming back' ) }, last: weekAgo, logs: { 'eqlog_Big_x.txt': 3 * mb } } );
    let attempts = 0;
    for ( let n = 0; n < 300; n++ ) {
        attempts += await t.maintenance.checkSchedule() ? 1 : 0;
        minutes( 1 );
    }
    check( 'A scheduled backup that keeps failing is left for the next scheduled time', attempts === 12 && t.preferences.lastScheduledLogBackup.getTime() === noon.getTime(), attempts );

    t = setUp( { rules: bySchedule( [ 1 ] ), last: weekAgo, logs: { 'eqlog_Big_x.txt': 3 * mb } } );
    const changed = new Date( t.now.getTime() + 1000 );
    t.beforeJob = () => { t.preferences.lastScheduledLogBackup = changed; };
    await t.maintenance.checkSchedule();
    check( 'A schedule that\'s changed during a backup still counts from the change', t.preferences.lastScheduledLogBackup === changed );

    t = setUp( { rules: bySchedule( [ 1 ] ), last: weekAgo, logs: { 'eqlog_Big_x.txt': 3 * mb } } );
    t.beforeJob = () => t.maintenance.stop();
    await t.maintenance.checkSchedule();
    check( 'Closing Nag during a scheduled backup leaves it due', t.preferences.lastScheduledLogBackup === weekAgo );

    t = setUp( { rules: bySchedule( [ 1 ] ), last: weekAgo, logs: { 'eqlog_Big_x.txt': 3 * mb } } );
    const { watched } = t;
    Object.defineProperty( t, 'watched', { configurable: true, get: () => { throw new Error( 'Oops.' ); } } );
    r = await t.maintenance.checkSchedule();
    Object.defineProperty( t, 'watched', { value: watched } );
    minutes( 11 );
    check( 'A scheduled backup that stopped is tried again for every log', r.failed[ 0 ].error === 'Oops.' && ( await t.maintenance.checkSchedule() )?.archived.length === 1 );

    // --== Waiting for backups ==--
    t = setUp( { logs: { 'eqlog_A_x.txt': 'a', 'eqlog_B_x.txt': 'b' } } );
    let ended = 0;
    t.maintenance.backUpNow().then( () => ended++ );
    const idle = t.maintenance.whenIdle().then( () => ended );
    // Started while waiting, so it's waited for too.
    t.onArchived = () => { t.onArchived = null; fs.writeFileSync( t.file( 'eqlog_A_x.txt' ), 'more' ); t.maintenance.backUpNow().then( () => ended++ ); };
    check( 'Nag can wait until every backup is done', await idle === 2 && !t.maintenance.isBusy, ended );
    t = setUp( { rules: { ...off, destination: path.join( tmp, 'nowhere' ) }, logs: { 'eqlog_A_x.txt': 'a' } } );
    t.maintenance.backUpNow();
    await t.maintenance.whenIdle();
    check( 'That includes one that never gets to archiving', t.jobs.length === 0 && t.history.length === 1 );
    await t.maintenance.whenIdle();
    check( 'With no backup running, there\'s no wait', !t.maintenance.isBusy );

    // --== Startup ==--
    t = setUp( { rules: bySchedule( [ 0, 1, 2, 3, 4, 5, 6 ] ), last: weekAgo, logs: { 'eqlog_Big_x.txt': 3 * mb }, unwatched: { 'eqlog_Gone_x_1795910400_pending.txt': 'left' } } );
    r = await t.maintenance.runStartup();
    check( 'A week of missed times means one run, which also picks up leftovers', r.archived.length === 2 && t.history.length === 1 && t.maintenance.checkSchedule() === null );

    const old = new Date( 2026, 8, 1, 10, 0, 0 );
    t = setUp( {
        rules: off,
        logs: { 'eqlog_A_x.txt': 'current' },
        unwatched: {
            'eqlog_A_x_1795910400_pending.txt': 'from a failed run',
            'archive_eqlog_B_x.txt': 'from an old version',
            'eqlog_A_x_1795910400_archived.zip.partial': 'half written',
            'notes_1795910400_pending.txt': 'not a log',
            'archive_eqlog_my notes.txt': 'not a log either',
            '-20261127_41761056archive_eqlog_A_x.txt': 'a copy',
        },
    } );
    fs.utimesSync( t.file( 'archive_eqlog_B_x.txt' ), old, old );
    r = await t.maintenance.runStartup();
    check( 'At startup, leftovers are archived even with maintenance off', r.archived.length === 2 && r.failed.length === 0, JSON.stringify( r.failed ) );
    check( 'A leftover\'s zip has the time it was renamed', t.zipText( 'eqlog_A_x_1795910400_archived.zip' ) === 'eqlog_A_x.txt:from a failed run' );
    check( 'An old leftover\'s zip has the time it was last written', t.zipText( `eqlog_B_x_${seconds( old )}_archived.zip` ) === 'eqlog_B_x.txt:from an old version' );
    check( 'Only leftovers and their half-written zips are removed', t.files() === [ '-20261127_41761056archive_eqlog_A_x.txt', 'archive_eqlog_my notes.txt', 'eqlog_A_x.txt', 'eqlog_A_x_1795910400_archived.zip', `eqlog_B_x_${seconds( old )}_archived.zip`, 'notes_1795910400_pending.txt' ].sort().join( ' ' ), t.files() );

    t = setUp( { rules: bySize( 1 ), logs: { 'eqlog_Big_x.txt': 2 * mb, 'eqlog_Small_x.txt': 10 } } );
    r = await t.maintenance.runStartup();
    check( 'At startup, logs over the size limit are archived', r.archived.length === 1 && fs.existsSync( t.file( 'eqlog_Small_x.txt' ) ) );

    // --== Failures ==--
    const zips = path.join( tmp, 'zips' );
    const to = destination => ( { ...off, destination } );
    fs.mkdirSync( zips );
    t = setUp( { rules: to( zips ), logs: { 'eqlog_A_x.txt': 'keep me' } } );
    // The folder disappears after the log was renamed, and a file takes its place.
    t.beforeJob = () => { fs.rmdirSync( zips ); fs.writeFileSync( zips, '' ); };
    r = await t.maintenance.backUpNow();
    const pending = `eqlog_A_x_${at}_pending.txt`;
    check( 'If archiving fails, the pending file is kept', r.failed.length === 1 && fs.readFileSync( t.file( pending ), 'utf-8' ) === 'keep me' );
    check( 'The failure is in the history', t.history.length === 1 && t.history[ 0 ].logs[ 0 ].error?.length > 0 && t.history[ 0 ].logs[ 0 ].output === null && t.history[ 0 ].logs[ 0 ].source === t.file( 'eqlog_A_x.txt' ), JSON.stringify( t.history ) );
    check( 'A failure gives a notification', t.notices.length === 1 && t.notices[ 0 ] === t.history[ 0 ] );
    t.beforeJob = null;
    fs.rmSync( zips );
    t.preferences.logMaintenanceRules = off;
    fs.writeFileSync( t.file( 'eqlog_A_x.txt' ), 'newer' );
    t.now = new Date( monday.getTime() + 5000 );
    r = await t.maintenance.backUpNow();
    check( 'The next run archives it too', r.archived.length === 2 && t.zipText( `eqlog_A_x_${at}_archived.zip` ).endsWith( ':keep me' ) && t.zipText( `eqlog_A_x_${at + 5}_archived.zip` ).endsWith( ':newer' ) && !fs.existsSync( t.file( pending ) ) );

    // --== Destination ==--
    fs.mkdirSync( zips );
    t = setUp( { rules: to( `  "${zips}"  ` ), logs: { 'eqlog_A_x.txt': 'elsewhere' } } );
    t.preferences.everquestInstallFolder = tmp;
    r = await t.maintenance.backUpNow();
    check( 'Zips go in the chosen folder', r.archived[ 0 ]?.output === path.join( zips, `eqlog_A_x_${at}_archived.zip` ) && fs.readdirSync( zips ).join() === `eqlog_A_x_${at}_archived.zip` && t.files() === '', `${t.files()} | ${fs.readdirSync( zips )}` );

    const gone = path.join( tmp, 'unplugged' );
    t = setUp( { rules: { ...bySize( 1 ), destination: gone }, logs: { 'eqlog_A_x.txt': 2 * mb }, unwatched: { 'eqlog_A_x_1795910400_pending.txt': 'left' } } );
    r = await t.maintenance.checkSize( t.file( 'eqlog_A_x.txt' ), 2 * mb );
    check( 'If the chosen folder is gone, the logs are left as they are', r.failed.length === 2 && t.files() === 'eqlog_A_x.txt eqlog_A_x_1795910400_pending.txt' && t.jobs.length === 0, t.files() );
    check( 'Nag doesn\'t create the missing folder', !fs.existsSync( gone ) );
    check( 'The history says what\'s wrong', t.history[ 0 ].logs.every( l => l.error.includes( gone ) ) );
    check( 'The size check leaves it alone for a while', t.maintenance.checkSize( t.file( 'eqlog_A_x.txt' ), 2 * mb ) === null );
    fs.mkdirSync( gone );
    t.now = new Date( monday.getTime() + 11 * 60 * 1000 );
    r = await t.maintenance.checkSize( t.file( 'eqlog_A_x.txt' ), 2 * mb );
    check( 'Once the folder is back, both are archived', r.archived.length === 2 && fs.readdirSync( gone ).length === 2 && t.files() === '' );

    const statusOf = async ( folder, options ) => ( await checkArchiveFolder( folder, options ) ).status;
    check( 'A folder that can be written to is fine, and no test file is left', await statusOf( zips ) === 'ok' && !fs.readdirSync( zips ).some( n => n.endsWith( '.tmp' ) ) );
    check( 'A path copied from Explorer is tidied up', ( await checkArchiveFolder( ` "${zips}" ` ) ).folder === zips );
    const deep = path.join( tmp, 'new', 'deeper' );
    check( 'A missing folder is reported as missing', await statusOf( deep ) === 'missing' && !fs.existsSync( deep ) );
    check( 'A missing folder is created when asked', await statusOf( deep, { create: true } ) === 'ok' && fs.existsSync( deep ) );
    const aFile = path.join( tmp, 'a file' );
    fs.writeFileSync( aFile, 'x' );
    check( 'A file isn\'t a folder', await statusOf( aFile ) === 'invalid' && await statusOf( aFile, { create: true } ) === 'invalid' );
    check( 'Only full paths are accepted', ( await Promise.all( [ 'Logs', '..\\Logs', '\\Logs', 'C:Logs', '', null, {} ].map( f => statusOf( f ) ) ) ).every( status => status === 'invalid' ) );
    const stat = fs.promises.stat;
    fs.promises.stat = () => new Promise( () => { } );
    const silent = await checkArchiveFolder( zips, { timeoutMs: 100 } );
    fs.promises.stat = stat;
    check( 'A folder that doesn\'t answer is refused', silent.status === 'invalid' && /isn't responding/.test( silent.error ) );
    const writeFile = fs.promises.writeFile;
    fs.promises.writeFile = async () => { throw Object.assign( new Error( 'EPERM: operation not permitted' ), { code: 'EPERM' } ); };
    check( 'A folder that can\'t be written to is refused', await statusOf( zips ) === 'invalid' );
    fs.promises.writeFile = writeFile;

    // A program that keeps the log open carries on writing to the renamed file.
    t = setUp( { logs: { 'eqlog_A_x.txt': 'one' } } );
    t.onArchived = message => fs.appendFileSync( message.source, ' two' );
    r = await t.maintenance.backUpNow();
    check( 'A pending file that\'s still being written to is kept', r.failed.length === 1 && r.archived.length === 0 && fs.readFileSync( t.file( pending ), 'utf-8' ) === 'one two' );
    check( 'Its incomplete zip is removed', t.files() === pending, t.files() );
    t.onArchived = null;
    r = await t.maintenance.backUpNow();
    check( 'The next run archives all of it, in one zip', r.archived.length === 1 && t.files() === `eqlog_A_x_${at}_archived.zip` && t.zipText( `eqlog_A_x_${at}_archived.zip` ).endsWith( ':one two' ), t.files() );

    // Renames that another program blocks.
    const rename = fs.promises.rename;
    const block = times => {
        let tries = 0;
        fs.promises.rename = async ( from, to ) => {
            if ( /_pending/.test( to ) && tries++ < times ) {
                // Windows's message has both names in it.
                throw Object.assign( new Error( `EBUSY: resource busy or locked, rename '${from}' -> '${to}'` ), { code: 'EBUSY' } );
            }
            return rename( from, to );
        };
        return () => tries;
    };
    t = setUp( { logs: { 'eqlog_A_x.txt': 'busy' } } );
    block( 2 );
    r = await t.maintenance.backUpNow();
    check( 'A rename that\'s blocked for a moment is tried again', r.archived.length === 1 );

    t = setUp( { rules: bySize( 1 ), logs: { 'eqlog_A_x.txt': 2 * mb, 'eqlog_B_x.txt': 2 * mb } } );
    const tries = block( 5 );
    r = await t.maintenance.checkSize( t.file( 'eqlog_A_x.txt' ), 2 * mb );
    check( 'A log that can\'t be renamed is left alone and reported', tries() === 6 && r.failed.length === 1 && r.failed[ 0 ].source === t.file( 'eqlog_A_x.txt' ) && fs.statSync( t.file( 'eqlog_A_x.txt' ) ).size === 2 * mb );
    check( 'The other logs are still archived', r.archived.length === 1 );
    check( 'The size check doesn\'t try it again straight away', t.maintenance.checkSize( t.file( 'eqlog_A_x.txt' ), 2 * mb ) === null );
    const firstProblem = r.failed[ 0 ].error;
    block( 5 );
    t.now = new Date( monday.getTime() + 11 * 60 * 1000 );
    r = await t.maintenance.checkSize( t.file( 'eqlog_A_x.txt' ), 2 * mb );
    check( 'The same problem gives the same error, so the history shows it once', r.failed[ 0 ].error === firstProblem && firstProblem.includes( 'EBUSY' ), `${firstProblem} | ${r.failed[ 0 ].error}` );
    t.now = new Date( monday.getTime() + 22 * 60 * 1000 );
    check( 'It\'s tried again later', ( await t.maintenance.checkSize( t.file( 'eqlog_A_x.txt' ), 2 * mb ) )?.archived.length === 1 );
    fs.promises.rename = rename;

    // A pending file that can't be deleted isn't archived twice.
    const rm = fs.promises.rm;
    t = setUp( { logs: { 'eqlog_A_x.txt': 'stuck' } } );
    fs.promises.rm = async ( file, options ) => {
        if ( /_pending/.test( file ) ) throw Object.assign( new Error( 'EPERM' ), { code: 'EPERM' } );
        return rm( file, options );
    };
    r = await t.maintenance.backUpNow();
    check( 'A pending file that can\'t be deleted isn\'t a failed backup', r.archived.length === 1 && r.failed.length === 0 && fs.existsSync( t.file( pending ) ) );
    fs.promises.rm = rm;
    r = await t.maintenance.backUpNow();
    check( 'The next run deletes it without archiving it again', r.archived.length === 0 && t.files() === `eqlog_A_x_${at}_archived.zip`, t.files() );

    // --== Stopping ==--
    t = setUp( { logs: { 'eqlog_A_x.txt': 'a' } } );
    run = t.maintenance.backUpNow();
    t.maintenance.stop();
    r = await run;
    check( 'A run that hasn\'t started when Nag closes doesn\'t touch the logs', r.archived.length === 0 && t.files() === 'eqlog_A_x.txt' );

    // Closed during a backup: the next start picks it up, so it's no failure.
    t = setUp( { logs: { 'eqlog_A_x.txt': 'a' } } );
    t.beforeJob = () => t.maintenance.stop();
    r = await t.maintenance.backUpNow();
    check( 'Closing Nag during a backup gives no notification', r.failed.length === 1 && t.notices.length === 0, JSON.stringify( r ) );

    // --== Notifications ==--
    const failure = ( ...logs ) => backupFailureText( { trigger: 'size', logs: logs.map( ( [ source, error ] ) => ( { source, error } ) ) } );
    const a = 'D:\\Logs\\eqlog_A_x.txt', b = 'D:\\Logs\\eqlog_B_x.txt';
    const text = [
        failure( [ a, 'The drive is gone.' ], [ b, null ] ).content,
        failure( [ a, 'The drive is gone.' ], [ b, 'The drive is gone.' ] ).content,
        failure( [ a, 'One.' ], [ b, 'Two.' ] ).content,
        failure( [ '', 'Oops.' ] ).content,
    ];
    check( 'The notification says which log failed and why', text[ 0 ] === 'eqlog_A_x.txt couldn\'t be archived. Nothing was lost. The drive is gone.', text[ 0 ] );
    check( 'Several logs with the same problem are one sentence', text[ 1 ] === '2 logs couldn\'t be archived. Nothing was lost. The drive is gone.', text[ 1 ] );
    check( 'Different problems are left to the history', text[ 2 ] === '2 logs couldn\'t be archived. Nothing was lost. Click here for the reasons.', text[ 2 ] );
    check( 'A run that stopped has a notification too', text[ 3 ] === 'The backup stopped. Nothing was lost. Oops.', text[ 3 ] );
    check( 'Windows\'s limit for the text is kept', failure( [ a, 'x'.repeat( 500 ) ] ).content.length === 255 );

    // --== Settings ==--
    const save = data => fs.writeFileSync( path.join( tmp, 'user-preferences.json' ), JSON.stringify( data ) );
    const entry = ( timestamp, logSchedule ) => ( { timestamp: timestamp.toISOString(), logSchedule, success: true } );
    const updated = data => { executeDataMigration( data ); return data; };
    const oldRules = { ...bySchedule( [ 1 ] ), includeAllWatched: true, includeLogFiles: [], excludeLogFiles: [] };
    const oldHistory = [ entry( weekAgo, '0 0 12 * * 1' ), entry( noon, 'Backup by Size' ) ];
    save( { version: 12, logMaintenanceRules: oldRules, logMaintenanceHistory: oldHistory } );
    check( 'Old history isn\'t shown before the update is done', new UserPreferencesStore().logMaintenanceHistory.length === 0 );

    const data = updated( { version: 12, logMaintenanceRules: oldRules, logMaintenanceHistory: oldHistory } );
    check( 'The update drops the old history and the unused settings', data.logMaintenanceHistory.length === 0 && JSON.stringify( data.logMaintenanceRules ) === JSON.stringify( bySchedule( [ 1 ] ) ), JSON.stringify( data ) );
    check( 'The update keeps a last run that\'s already saved', updated( { version: 12, lastScheduledLogBackup: noon.toISOString(), logMaintenanceHistory: oldHistory } ).lastScheduledLogBackup === noon.toISOString() );
    check( 'The update works without log settings or history', updated( { version: 12 } ).version === 13 );

    save( data );
    let preferences = new UserPreferencesStore();
    check( 'After an update, the last scheduled run comes from the old history', preferences.lastScheduledLogBackup?.getTime() === weekAgo.getTime(), preferences.lastScheduledLogBackup );
    preferences.logMaintenanceRules = { ...bySchedule( [ 1 ] ), maxLogFileSizeMb: 20 };
    check( 'Saving the same schedule keeps the last run', preferences.lastScheduledLogBackup.getTime() === weekAgo.getTime() );
    const before = Date.now();
    preferences.logMaintenanceRules = bySchedule( [ 1 ], 9 );
    check( 'A changed schedule counts from now', preferences.lastScheduledLogBackup.getTime() >= before );
    preferences.lastScheduledLogBackup = noon;
    preferences = new UserPreferencesStore();
    check( 'The last scheduled run is saved', preferences.lastScheduledLogBackup?.getTime() === noon.getTime() );
    preferences.logMaintenanceRules = off;
    preferences.logMaintenanceRules = bySchedule( [ 1 ], 9 );
    check( 'Turning the schedule back on counts from now', preferences.lastScheduledLogBackup.getTime() >= before );

    // --== History ==--
    save( { version: 13 } );
    preferences = new UserPreferencesStore();
    const backup = ( n, trigger, error = null ) => ( { startedAt: new Date( monday.getTime() + n * 1000 ).toISOString(), endedAt: new Date( monday.getTime() + n * 1000 + 500 ).toISOString(), trigger, logs: [ { source: 'a.txt', output: null, size: null, archivedSize: null, error } ] } );
    for ( let n = 1; n <= 55; n++ ) {
        preferences.addLogMaintenanceHistory( backup( n, 'now' ) );
    }
    let history = new UserPreferencesStore().logMaintenanceHistory;
    check( 'The last 50 backups are kept', history.length === 50 && history[ 0 ].startedAt === backup( 6 ).startedAt && history[ 49 ].startedAt === backup( 55 ).startedAt );
    const isNew = [ 60, 61, 62 ].map( n => preferences.addLogMaintenanceHistory( backup( n, 'size', 'unplugged' ), { isRetry: true } ) );
    check( 'Only the first of the same failures is new', isNew.join() === 'true,false,false', isNew.join() );
    history = new UserPreferencesStore().logMaintenanceHistory;
    check( 'The same failure by size, over and over, is one entry', history.length === 50 && history[ 49 ].startedAt === backup( 60 ).startedAt && history[ 49 ].endedAt === backup( 62 ).endedAt && history[ 48 ].trigger === 'now' );
    preferences.addLogMaintenanceHistory( backup( 63, 'size', 'full' ), { isRetry: true } );
    preferences.addLogMaintenanceHistory( backup( 64, 'now', 'full' ) );
    preferences.addLogMaintenanceHistory( backup( 65, 'now', 'full' ) );
    check( 'Other failures have their own entries', preferences.logMaintenanceHistory.slice( -4 ).map( b => b.startedAt ).join() === [ 60, 63, 64, 65 ].map( n => backup( n ).startedAt ).join() );

    // The maintenance itself, with these preferences.
    t = setUp( { logs: { 'eqlog_A_x.txt': 2 * mb } } );
    preferences.logMaintenanceRules = { ...bySize( 1 ), destination: path.join( tmp, 'never there' ) };
    const notices = [];
    const repeating = new LogMaintenance( { preferences, archiver: new LogArchiver( { log: quiet, fork: fork( t ) } ), getLogFiles: () => t.watched, onFailed: entry => notices.push( entry ), log: quiet, now: () => t.now } );
    for ( let n = 0; n < 3; n++ ) {
        await repeating.checkSize( t.watched[ 0 ], 2 * mb );
        t.now = new Date( t.now.getTime() + 11 * 60 * 1000 );
    }
    check( 'The same failure over and over gives one notification', notices.length === 1, notices.length );

    // Two logs that reach the limit at different times, so they take turns failing.
    const keepTrying = async ( rules, trigger ) => {
        t = setUp( { logs: { 'eqlog_B_x.txt': 3 * mb, 'eqlog_C_x.txt': 3 * mb } } );
        save( { version: 13, logMaintenanceRules: { ...rules, destination: path.join( tmp, 'never there' ) }, lastScheduledLogBackup: weekAgo.toISOString() } );
        const store = new UserPreferencesStore();
        const told = [];
        const watched = [ t.watched[ 0 ] ];
        const maintenance = new LogMaintenance( { preferences: store, archiver: new LogArchiver( { log: quiet, fork: fork( t ) } ), getLogFiles: () => watched, onFailed: entry => told.push( entry ), log: quiet, now: () => t.now } );
        for ( let n = 0; n < 60; n++ ) {
            if ( n === 3 ) watched.push( t.watched[ 1 ] );
            await trigger( maintenance, watched );
            minutes( 1 );
        }
        return { told, store, maintenance, watched };
    };
    let kept2 = await keepTrying( bySize( 1 ), async ( m, watched ) => { for ( const log of watched ) await m.checkSize( log, 3 * mb ); } );
    check( 'Logs that take turns failing give one notification each', kept2.told.length === 2 && kept2.store.logMaintenanceHistory.length === 2, `${kept2.told.length} notifications, ${kept2.store.logMaintenanceHistory.length} entries` );

    // It works again, and then fails again.
    const never = path.join( tmp, 'never there' );
    fs.mkdirSync( never );
    minutes( 11 );
    await kept2.maintenance.checkSize( kept2.watched[ 0 ], 3 * mb );
    fs.rmSync( never, { recursive: true } );
    fs.writeFileSync( kept2.watched[ 0 ], Buffer.alloc( 3 * mb, 'x' ) );
    minutes( 11 );
    await kept2.maintenance.checkSize( kept2.watched[ 0 ], 3 * mb );
    check( 'A failure after a backup that worked gives a new notification', kept2.told.length === 3, kept2.told.length );

    kept2 = await keepTrying( bySchedule( [ 1 ] ), m => m.checkSchedule() );
    check( 'A scheduled backup that\'s tried again gives one notification', kept2.told.length === 1 && kept2.store.logMaintenanceHistory.length === 1, `${kept2.told.length} notifications` );

    fs.rmSync( tmp, { recursive: true, force: true } );
    finish();

} )().catch( error => {
    fs.rmSync( tmp, { recursive: true, force: true } );
    abort( error );
} );
