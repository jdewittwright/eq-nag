// Decides which logs to back up and when, and takes each one through the steps:
//
//  0. Check that the archive folder can be written to. If it can't, the log is
//     left as it is.
//  1. Rename the log to eqlog_<Character>_<server>_<unix seconds>_pending.txt.
//     EverQuest opens its log by name for every write, so its next line starts a
//     new log. Nag never creates the new log, since that could wipe a line.
//  2. Archive the pending file into its own zip (see log-archiver.js).
//  3. Delete the pending file, only once its zip is written and checked.
//
// A pending file that couldn't be archived stays where it is, and is tried again
// at the next run and when Nag starts.

const fs = require( 'fs' );
const fsp = fs.promises;
const path = require( 'path' );
const { LogMaintenanceHistory, LogMaintenanceHistoryLog, LogMaintenancePlanTypes } = require( './data/models/common' );
const { archiveOutputPath, defaultArchiveFolder } = require( './log-archiver' );
const { checkArchiveFolder, cleanFolderPath } = require( './utilities/archive-folder' );
const { parseLogFileName } = require( './utilities/log-file-names' );
const { logBackupSchedule, lastScheduledTime } = require( './utilities/log-schedule' );

const bytesPerMb = 1024 * 1024;

/** A scheduled run leaves logs smaller than this for the next one. */
const scheduledMinimumBytes = 2 * bytesPerMb;

/** How long after Nag starts the startup run happens. */
const startupDelayMs = 5 * 1000;

/** How often the schedule is checked. */
const scheduleCheckMs = 60 * 1000;

/** How long to wait before each new try when another program has the file open. */
const retryDelaysMs = [ 100, 250, 500, 1000 ];

/** How long a log that couldn't be backed up is left alone by the size check, which runs every few seconds. */
const failureWaitMs = 10 * 60 * 1000;

const sleep = ms => new Promise( resolve => setTimeout( resolve, ms ) );

/**
 * Says why a log couldn't be renamed. Windows's own message has the new name in
 * it, which is different every time, and the history shows repeats as one entry.
 *
 * @param {any} error The error.
 */
function renameProblem( error ) {
    const reason = [ 'EBUSY', 'EPERM', 'EACCES' ].includes( error?.code ) ? 'Another program may be using it' : 'Windows reported an error';
    return `The log couldn't be renamed. ${reason} (${error?.code ?? error?.message ?? error}).`;
}

/** @param {string} file A path, which Windows compares without regard to case. */
const pathKey = file => path.resolve( file ).toLowerCase();

/**
 * Runs a file operation, trying again if another program has the file open in a
 * way that blocks it.
 *
 * @template T
 * @returns {Promise<T>}
 * @param {() => Promise<T>} operation The file operation.
 */
async function withRetries( operation ) {
    for ( const delay of retryDelaysMs ) {
        try {
            return await operation();
        } catch ( error ) {
            if ( ![ 'EBUSY', 'EPERM', 'EACCES' ].includes( error?.code ) ) {
                throw error;
            }
        }
        await sleep( delay );
    }
    return await operation();
}

/**
 * The path to rename a log to before it's archived. It's in the same folder, so
 * the rename is a single step. An existing file's name is never returned, since
 * a rename would replace that file.
 *
 * @returns {string}
 *
 * @param {string} logFile The full path to the log.
 * @param {Date} date The time of the run.
 */
function pendingLogPath( logFile, date ) {
    const { dir, name, ext } = path.parse( logFile );
    const base = `${name}_${Math.floor( date.getTime() / 1000 )}_pending`;
    let candidate = path.join( dir, `${base}${ext}` );
    for ( let n = 2; fs.existsSync( candidate ); n++ ) {
        candidate = path.join( dir, `${base}-${n}${ext}` );
    }
    return candidate;
}

/**
 * Returns the log's original name if this is a log that was renamed for a backup:
 * a pending file, or an `archive_eqlog_…` file from before Nag used those.
 *
 * @returns {{ entryName: string, date: Date | null } | null} The original name, and when the log was renamed if the name says so.
 *
 * @param {string} fileName The file's name, without its folder.
 */
function parseRenamedLog( fileName ) {
    const pending = /^(?<name>.+)_(?<seconds>\d{10,11})_pending(?:-\d+)?(?<ext>\.[^.]+)$/i.exec( fileName )?.groups;
    if ( pending ) {
        return { entryName: `${pending.name}${pending.ext}`, date: new Date( +pending.seconds * 1000 ) };
    }

    const old = /^archive_(?<name>eqlog_.+)$/i.exec( fileName )?.groups;
    if ( old ) {
        return { entryName: old.name, date: null };
    }

    return null;
}

/**
 * The history entry for a run.
 *
 * @returns {LogMaintenanceHistory}
 *
 * @param {LogMaintenanceHistory['trigger']} trigger What started the run.
 * @param {Date} startedAt When the run started.
 * @param {Date} endedAt When the run ended.
 * @param {ArchiveResult} result Which logs were archived, and which weren't.
 */
function historyEntry( trigger, startedAt, endedAt, { archived, failed } ) {
    // The log's own path means more to the user than that of the renamed file.
    const originalPath = source => {
        const entryName = parseRenamedLog( path.basename( source ) )?.entryName;
        return entryName ? path.join( path.dirname( source ), entryName ) : source;
    };
    return Object.assign( new LogMaintenanceHistory(), {
        startedAt: startedAt.toISOString(),
        endedAt: endedAt.toISOString(),
        trigger,
        logs: [
            ...failed.map( ( { source, error } ) => Object.assign( new LogMaintenanceHistoryLog(), { source: originalPath( source ), error } ) ),
            ...archived.map( ( { source, output, bytes, sourceBytes } ) => Object.assign( new LogMaintenanceHistoryLog(), { source: originalPath( source ), output, size: sourceBytes, archivedSize: bytes } ) ),
        ],
    } );
}

/**
 * @typedef {import('./log-archiver').ArchiveResult} ArchiveResult
 *
 * @typedef {object} RenamedLog
 * @property {string} source The full path of the renamed log.
 * @property {string} entryName The log's original name.
 * @property {Date} date When the log was renamed.
 * @property {boolean} [leftover] True if an earlier run renamed it.
 */

class LogMaintenance {

    /** @type {import('./data/user-preferences')} */
    #preferences;

    /** @type {import('./log-archiver').LogArchiver} */
    #archiver;

    /** @type {() => string[]} */
    #getLogFiles;

    /** @type {(logFile: string) => void} */
    #onRenamed;

    /** @type {(entry: LogMaintenanceHistory) => void} */
    #onFinished;

    /** @type {(entry: LogMaintenanceHistory) => void} */
    #onFailed;

    /** @type {{ info: Function, warn: Function, error: Function }} */
    #log;

    /** @type {() => Date} */
    #now;

    /** @type {Promise<any>} The last run, finished or not. Each new run waits for it. */
    #lastRun = Promise.resolve();

    #runCount = 0;
    #sizeRunQueued = false;
    #stopped = false;

    /** @type {Map<string, number>} When the size check may try again, for logs that couldn't be backed up. */
    #retryAfter = new Map();

    /** @type {Set<string>} Renamed logs that are in their zip, but couldn't be deleted. */
    #archivedNotDeleted = new Set();

    #startTimer = null;
    #scheduleTimer = null;

    /**
     * @param {object} options
     * @param {import('./data/user-preferences')} options.preferences The user preferences.
     * @param {import('./log-archiver').LogArchiver} options.archiver Writes the zips.
     * @param {() => string[]} options.getLogFiles Returns the logs to look after.
     * @param {(logFile: string) => void} [options.onRenamed] Called when a log was renamed, so a new one will start from empty.
     * @param {(entry: LogMaintenanceHistory) => void} [options.onFinished] Called after a run that had something to archive, once it's in the history.
     * @param {(entry: LogMaintenanceHistory) => void} [options.onFailed] Called when there's a failure to tell the user about. Not for one that only repeats, or because Nag is closing.
     * @param {{ info: Function, warn: Function, error: Function }} [options.log] Where log messages go.
     * @param {() => Date} [options.now] The current time. Tests pass their own.
     */
    constructor( { preferences, archiver, getLogFiles, onRenamed = () => { }, onFinished = () => { }, onFailed = () => { }, log = console, now = () => new Date() } ) {
        this.#preferences = preferences;
        this.#archiver = archiver;
        this.#getLogFiles = getLogFiles;
        this.#onRenamed = onRenamed;
        this.#onFinished = onFinished;
        this.#onFailed = onFailed;
        this.#log = log;
        this.#now = now;
    }

    /** True while a run is going or waiting. */
    get isBusy() {
        return this.#runCount > 0;
    }

    /**
     * Starts the automatic backups: one run shortly after Nag starts, then
     * whenever the schedule says so. The log watchers call checkSize.
     */
    start() {
        this.#startTimer = setTimeout( () => {
            this.runStartup();
            this.#scheduleTimer = setInterval( () => this.checkSchedule(), scheduleCheckMs );
        }, startupDelayMs );
    }

    /**
     * Stops the automatic backups and ends a running one. Logs that were renamed
     * but not archived are picked up the next time Nag starts.
     */
    stop() {
        this.#stopped = true;
        clearTimeout( this.#startTimer );
        clearInterval( this.#scheduleTimer );
        this.#archiver.stop();
    }

    /**
     * Archives what's left over from earlier runs, and any log that became due
     * while Nag was closed. Missing several scheduled times still means one run.
     *
     * @returns {Promise<ArchiveResult>}
     */
    runStartup() {
        return this.checkSchedule() ?? this.#queueRun( 'startup', size => this.#isOverSizeLimit( size ) );
    }

    /**
     * Archives every watched log that isn't empty.
     *
     * @returns {Promise<ArchiveResult>} Which logs were archived, and which weren't. It never rejects.
     */
    backUpNow() {
        return this.#queueRun( 'now', () => true );
    }

    /**
     * Starts a run if backups are by size and this log is over the limit. The
     * run checks the other watched logs too.
     *
     * @returns {Promise<ArchiveResult> | null} The run, or null if none was started.
     *
     * @param {string} logFile The full path to the log.
     * @param {number} size The log's size in bytes.
     */
    checkSize( logFile, size ) {
        if ( this.#stopped || this.#sizeRunQueued || !this.#isOverSizeLimit( size ) || this.#isWaitingToRetry( logFile ) ) {
            return null;
        }

        this.#sizeRunQueued = true;
        return this.#queueRun( 'size', ( size, file ) => this.#isOverSizeLimit( size ) && !this.#isWaitingToRetry( file ) )
            .finally( () => this.#sizeRunQueued = false );
    }

    /**
     * Starts a run if a scheduled time has passed since the last one.
     *
     * @returns {Promise<ArchiveResult> | null} The run, or null if none was started.
     */
    checkSchedule() {
        try {
            const schedule = logBackupSchedule( this.#preferences.logMaintenanceRules );
            if ( schedule == null || this.#stopped ) {
                return null;
            }

            const last = this.#preferences.lastScheduledLogBackup;
            if ( last == null ) {
                // Nothing has been missed if there's no earlier run to count from.
                this.#preferences.lastScheduledLogBackup = this.#now();
                return null;
            }

            const due = lastScheduledTime( schedule, this.#now() );
            if ( due.getTime() <= last.getTime() ) {
                return null;
            }

            // Saved before the run, so a run that fails waits for the next
            // scheduled time instead of being tried again every minute.
            this.#preferences.lastScheduledLogBackup = due;
            return this.#queueRun( 'schedule', size => size >= scheduledMinimumBytes );

        } catch ( error ) {
            this.#log.error( 'LogMaintenance > Could not check the backup schedule.', error );
            return null;
        }
    }

    /** @param {number} size A log's size in bytes. */
    #isOverSizeLimit( size ) {
        const rules = this.#preferences.logMaintenanceRules;
        const limitMb = +( rules?.maxLogFileSizeMb ?? 0 );
        return rules?.enableLogFileMaintenance === true
            && rules.maintenancePlan === LogMaintenancePlanTypes.BySize
            && limitMb > 0
            && size > limitMb * bytesPerMb;
    }

    /** @param {string} logFile The full path to the log. */
    #isWaitingToRetry( logFile ) {
        return ( this.#retryAfter.get( pathKey( logFile ) ) ?? 0 ) > this.#now().getTime();
    }

    /**
     * Queues a run. Runs happen one at a time, in order.
     *
     * @returns {Promise<ArchiveResult>} It never rejects.
     *
     * @param {LogMaintenanceHistory['trigger']} trigger What started the run.
     * @param {(size: number, logFile: string) => boolean} isDue Whether to archive a log that isn't empty.
     */
    #queueRun( trigger, isDue ) {
        this.#runCount++;

        const run = this.#lastRun.then( async () => {
            /** @type {ArchiveResult} */
            const result = { archived: [], failed: [] };
            const startedAt = this.#now();
            try {
                if ( !this.#stopped ) {
                    await this.#run( trigger, isDue, result );
                }
            } catch ( error ) {
                this.#log.error( `LogMaintenance > The run stopped (${trigger}).`, error );
                result.failed.push( { source: '', error: `${error?.message ?? error}` } );
            } finally {
                this.#runCount--;
            }

            if ( result.archived.length > 0 || result.failed.length > 0 ) {
                const entry = historyEntry( trigger, startedAt, this.#now(), result );
                let isNew = true;
                try {
                    isNew = this.#preferences.addLogMaintenanceHistory( entry ) !== false;
                    this.#onFinished( entry );
                } catch ( error ) {
                    this.#log.error( 'LogMaintenance > Could not save the history.', error );
                }

                if ( result.failed.length > 0 && isNew && !this.#stopped ) {
                    try {
                        this.#onFailed( entry );
                    } catch ( error ) {
                        this.#log.error( 'LogMaintenance > Could not report the failure.', error );
                    }
                }
            }
            return result;
        } );

        this.#lastRun = run;
        return run;
    }

    /**
     * @param {string} trigger What started the run.
     * @param {(size: number, logFile: string) => boolean} isDue Whether to archive a log that isn't empty.
     * @param {ArchiveResult} result Receives which logs were archived, and which weren't.
     */
    async #run( trigger, isDue, result ) {
        const logFiles = this.#watchedLogs();
        const checkFolder = this.#folderChecker();
        /** @type {RenamedLog[]} */
        const renamed = [];

        for ( const leftover of await this.#findLeftovers( logFiles ) ) {
            const problem = await checkFolder( leftover.source );
            if ( problem ) {
                this.#fail( result, leftover.source, problem );
            } else {
                renamed.push( leftover );
            }
        }

        for ( const logFile of logFiles ) {
            if ( this.#stopped ) {
                return;
            }

            const stats = await fsp.stat( logFile ).catch( () => null );
            if ( !stats?.isFile() || stats.size === 0 || !isDue( stats.size, logFile ) ) {
                continue;
            }

            // Renaming a log that can't be archived would only leave more and more
            // pending files behind.
            const problem = await checkFolder( logFile );
            if ( problem ) {
                this.#retryAfter.set( pathKey( logFile ), this.#now().getTime() + failureWaitMs );
                this.#fail( result, logFile, problem );
                continue;
            }

            try {
                renamed.push( await this.#renameLog( logFile ) );
            } catch ( error ) {
                if ( error?.code !== 'ENOENT' ) {
                    this.#retryAfter.set( pathKey( logFile ), this.#now().getTime() + failureWaitMs );
                    this.#log.error( 'LogMaintenance > The rename failed.', error );
                    this.#fail( result, logFile, renameProblem( error ) );
                }
            }
        }

        if ( renamed.length > 0 && !this.#stopped ) {
            this.#log.info( `LogMaintenance > Logs to archive: ${renamed.length} (${trigger}).` );
            await this.#archive( renamed, result );
        }
    }

    /**
     * The folder a log's zip goes in.
     *
     * @param {string} source The full path to the log.
     */
    #archiveFolder( source ) {
        return cleanFolderPath( this.#preferences.logMaintenanceRules?.destination )
            || defaultArchiveFolder( source, this.#preferences.everquestInstallFolder );
    }

    /**
     * Returns a function that checks the folder a log's zip goes in, and returns
     * what's wrong with it, or null. Each folder is only checked once. A folder
     * that was fine when it was chosen can be gone, such as on a network drive.
     *
     * @returns {(source: string) => Promise<string | null>}
     */
    #folderChecker() {
        /** @type {Map<string, Promise<import('./utilities/archive-folder').ArchiveFolderCheck>>} */
        const checks = new Map();
        return async source => {
            const folder = this.#archiveFolder( source );
            if ( !checks.has( pathKey( folder ) ) ) {
                checks.set( pathKey( folder ), checkArchiveFolder( folder ) );
            }
            return ( await checks.get( pathKey( folder ) ) ).error ?? null;
        };
    }

    /** The watched logs, each listed once. */
    #watchedLogs() {
        const logs = new Map();
        for ( const logFile of this.#getLogFiles() ) {
            if ( typeof logFile === 'string' && logFile.length > 0 && !logs.has( pathKey( logFile ) ) ) {
                logs.set( pathKey( logFile ), logFile );
            }
        }
        return [ ...logs.values() ];
    }

    /**
     * Renames a log out of EverQuest's way.
     *
     * @returns {Promise<RenamedLog>}
     *
     * @param {string} logFile The full path to the log.
     */
    async #renameLog( logFile ) {
        const date = this.#now();
        const source = pendingLogPath( logFile, date );

        await withRetries( () => fsp.rename( logFile, source ) );

        this.#retryAfter.delete( pathKey( logFile ) );
        this.#log.info( `LogMaintenance > Renamed ${logFile} to ${path.basename( source )}` );
        this.#onRenamed( logFile );

        return { source, entryName: path.basename( logFile ), date };
    }

    /**
     * Finds logs that an earlier run renamed but didn't archive, in the folders
     * of the watched logs.
     *
     * @returns {Promise<RenamedLog[]>}
     *
     * @param {string[]} logFiles The watched logs.
     */
    async #findLeftovers( logFiles ) {
        const folders = new Map( logFiles.map( logFile => [ pathKey( path.dirname( logFile ) ), path.dirname( logFile ) ] ) );
        const watched = new Set( logFiles.map( pathKey ) );
        /** @type {RenamedLog[]} */
        const leftovers = [];

        for ( const folder of folders.values() ) {
            const names = await fsp.readdir( folder ).catch( () => [] );

            for ( const name of names ) {
                const source = path.join( folder, name );
                const parsed = parseRenamedLog( name );

                // Only logs, so that other files with similar names are left alone.
                if ( !parsed || !( parseLogFileName( parsed.entryName ) || watched.has( pathKey( path.join( folder, parsed.entryName ) ) ) ) ) {
                    continue;
                }

                const stats = await fsp.stat( source ).catch( () => null );
                if ( !stats?.isFile() || watched.has( pathKey( source ) ) ) {
                    continue;
                }

                if ( this.#archivedNotDeleted.has( pathKey( source ) ) ) {
                    await this.#deleteArchived( source );
                    continue;
                }

                // An old archive_ file's name has no time, but renaming a file
                // doesn't change when it was last written.
                leftovers.push( { source, entryName: parsed.entryName, date: parsed.date ?? stats.mtime, leftover: true } );
            }
        }

        return leftovers;
    }

    /**
     * Archives each renamed log into its own zip, and deletes the ones that were
     * archived.
     *
     * @param {RenamedLog[]} renamed The renamed logs.
     * @param {ArchiveResult} result Receives which logs were archived, and which weren't.
     */
    async #archive( renamed, result ) {
        const archives = [];
        const outputs = new Set();

        for ( const { source, entryName, date, leftover } of renamed ) {
            try {
                const folder = this.#archiveFolder( source );

                if ( leftover ) {
                    // Left half-written if Nag was closed during the backup.
                    await fsp.rm( `${archiveOutputPath( folder, entryName, date, { ignoreExisting: true } )}.partial`, { force: true } );
                }

                const output = archiveOutputPath( folder, entryName, date, { taken: outputs } );
                outputs.add( output );
                archives.push( { source, entryName, output } );
            } catch ( error ) {
                this.#fail( result, source, `${error?.message ?? error}` );
            }
        }

        if ( archives.length === 0 || this.#stopped ) {
            return;
        }

        const { archived, failed } = await this.#archiver.archive( archives );

        for ( const { source, error } of failed ) {
            this.#fail( result, source, error );
        }

        for ( const item of archived ) {
            // A program that keeps its log open carries on writing to the renamed
            // file, so make sure the zip has all of it.
            const size = ( await fsp.stat( item.source ).catch( () => null ) )?.size;
            if ( size != null && size !== item.sourceBytes ) {
                this.#fail( result, item.source, 'The log was still being written to while it was archived.' );
                // The next run archives the whole log, so this zip isn't needed.
                await fsp.rm( item.output, { force: true } ).catch( error => this.#log.error( `LogMaintenance > Could not delete ${item.output}`, error ) );
                continue;
            }

            result.archived.push( item );
            this.#log.info( `LogMaintenance > Archived ${item.source} to ${item.output}` );
            await this.#deleteArchived( item.source );
        }
    }

    /**
     * Deletes a renamed log that's safely in its zip. If it can't be deleted,
     * that's only logged; the next run tries again, without archiving it twice.
     *
     * @param {string} source The full path of the renamed log.
     */
    async #deleteArchived( source ) {
        try {
            await withRetries( () => fsp.rm( source, { force: true } ) );
            this.#archivedNotDeleted.delete( pathKey( source ) );
        } catch ( error ) {
            this.#archivedNotDeleted.add( pathKey( source ) );
            this.#log.error( `LogMaintenance > Could not delete ${source}`, error );
        }
    }

    /**
     * @param {ArchiveResult} result The run's result.
     * @param {string} source The log that failed.
     * @param {string} error What went wrong.
     */
    #fail( result, source, error ) {
        result.failed.push( { source, error } );
        this.#log.error( `LogMaintenance > Could not archive ${source}: ${error}` );
    }

}

module.exports = { LogMaintenance, pendingLogPath, parseRenamedLog };
