// Runs log archive jobs in a utilityProcess (threads/log-archive-worker.js), one
// job at a time, and works out where each log's zip goes.

const { randomUUID } = require( 'crypto' );
const fs = require( 'fs' );
const path = require( 'path' );

const workerPath = path.join( __dirname, 'threads', 'log-archive-worker.js' );

/**
 * @typedef {object} ArchiveItem
 * @property {string} source The file to archive.
 * @property {string} entryName The name of the entry in the zip.
 * @property {string} output The full path of the zip to write.
 *
 * @typedef {object} ArchiveResult
 * @property {{ source: string, output: string, bytes: number, sourceBytes: number }[]} archived The logs that were archived, with the size of the zip and of what was read from the log.
 * @property {{ source: string, error: string }[]} failed The logs that weren't.
 */

/**
 * The Logs folder in the EverQuest install folder.
 *
 * @returns {string | null} The folder, or null if it isn't known or doesn't exist.
 *
 * @param {string | null | undefined} everquestInstallFolder The EverQuest install folder.
 */
function everquestLogsFolder( everquestInstallFolder ) {
    const logs = everquestInstallFolder?.length > 0 ? path.join( everquestInstallFolder, 'Logs' ) : null;
    return logs && fs.existsSync( logs ) ? logs : null;
}

/**
 * The folder a log's zip goes in when no destination is set: the EverQuest Logs
 * folder if the install folder is known, otherwise the log's own folder.
 *
 * @param {string} source The file being archived.
 * @param {string | null | undefined} everquestInstallFolder The EverQuest install folder.
 */
function defaultArchiveFolder( source, everquestInstallFolder ) {
    return everquestLogsFolder( everquestInstallFolder ) ?? path.dirname( source );
}

/**
 * The full path for a log's zip: `eqlog_<Character>_<server>_<unix seconds>_archived.zip`,
 * with `-2`, `-3` and so on added if that name is taken.
 *
 * @param {string} folder The folder the zip goes in.
 * @param {string} entryName The log's name, as it is in the zip.
 * @param {Date} date When the log was renamed for the backup.
 * @param {object} [options]
 * @param {Set<string>} [options.taken] Paths given to other logs in the same job.
 * @param {boolean} [options.ignoreExisting] Returns the first name, even if it's taken.
 */
function archiveOutputPath( folder, entryName, date = new Date(), { taken = new Set(), ignoreExisting = false } = {} ) {
    const base = `${entryName.replace( /\.txt$/i, '' )}_${Math.floor( date.getTime() / 1000 )}_archived`;
    let candidate = path.join( folder, `${base}.zip` );
    const isTaken = file => taken.has( file ) || fs.existsSync( file ) || fs.existsSync( `${file}.partial` );
    for ( let n = 2; !ignoreExisting && isTaken( candidate ); n++ ) {
        candidate = path.join( folder, `${base}-${n}.zip` );
    }
    return candidate;
}










/**
 * How long the worker can go without reporting anything before it counts as
 * stuck, for example because a network drive stopped answering.
 */
const defaultStallMs = 5 * 60 * 1000;

class LogArchiver {

    /** @type {{ job: { jobId: string, archives: ArchiveItem[] }, resolve: (result: ArchiveResult) => void }[]} */
    #queue = [];

    /** @type {Electron.UtilityProcess | null} */
    #child = null;

    #running = false;

    #isDev = false;

    /** @type {(progress: { completePercent: number, label: string }) => void} */
    #onProgress;

    /** @type {{ info: Function, warn: Function, error: Function }} */
    #log;

    /** @type {typeof Electron.utilityProcess.fork} */
    #fork;

    #stallMs = defaultStallMs;

    /**
     * @param {object} options
     * @param {boolean} [options.isDev] Lets a debugger attach to the worker (port 9231).
     * @param {(progress: { completePercent: number, label: string }) => void} [options.onProgress] Receives progress for the main window.
     * @param {{ info: Function, warn: Function, error: Function }} [options.log] Where the worker's log messages go.
     * @param {typeof Electron.utilityProcess.fork} [options.fork] Starts the worker. Tests pass their own.
     * @param {number} [options.stallMs] How long the worker can go without reporting anything.
     */
    constructor( { isDev = false, onProgress = () => { }, log = console, fork, stallMs = defaultStallMs } = {} ) {
        this.#stallMs = stallMs;
        this.#isDev = isDev === true;
        this.#onProgress = onProgress;
        this.#log = log;
        this.#fork = fork ?? ( ( ...args ) => require( 'electron' ).utilityProcess.fork( ...args ) );
    }

    /** True while a job is running or waiting. */
    get isBusy() {
        return this.#running || this.#queue.length > 0;
    }

    /**
     * Archives the given logs. Jobs run one at a time, in the order they're
     * given; this one waits for any before it.
     *
     * @returns {Promise<ArchiveResult>} Which logs were archived, and which weren't. It never rejects.
     *
     * @param {ArchiveItem[]} archives What to archive, and where.
     */
    archive( archives ) {
        return new Promise( resolve => {
            this.#queue.push( { job: { jobId: randomUUID(), archives: archives ?? [] }, resolve } );
            this.#next();
        } );
    }

    /**
     * Ends the running job and drops any waiting ones. Logs that weren't
     * reported as archived count as failed; their files are left as they are.
     */
    stop() {
        for ( const waiting of this.#queue.splice( 0 ) ) {
            waiting.resolve( {
                archived: [],
                failed: waiting.job.archives.map( a => ( { source: a.source, error: 'Nag closed before the log was archived.' } ) ),
            } );
        }
        this.#child?.kill();
    }

    async #next() {
        if ( this.#running || this.#queue.length === 0 ) {
            return;
        }

        this.#running = true;
        const { job, resolve } = this.#queue.shift();

        let result;
        try {
            result = job.archives.length > 0 ? await this.#run( job ) : { archived: [], failed: [] };
        } catch ( error ) {
            result = { archived: [], failed: job.archives.map( a => ( { source: a.source, error: `${error?.message ?? error}` } ) ) };
        }

        this.#running = false;

        if ( this.#queue.length === 0 ) {
            this.#onProgress( {
                completePercent: 1,
                label: result.failed.length > 0 ? 'Archiving failed' : 'Archiving complete',
            } );
        }

        resolve( result );
        this.#next();
    }

    /**
     * Runs one job in a new worker process.
     *
     * @returns {Promise<ArchiveResult>}
     *
     * @param {{ jobId: string, archives: ArchiveItem[] }} job The job.
     */
    #run( job ) {
        return new Promise( ( resolve, reject ) => {
            /** @type {ArchiveResult} */
            const result = { archived: [], failed: [] };
            const reported = new Set();
            let finished = false;
            let settled = false;

            /** Ends the job. Logs the worker didn't report count as failed, with this error. */
            const settle = error => {
                if ( settled ) {
                    return;
                }
                settled = true;
                clearInterval( stallTimer );
                if ( this.#child === child ) {
                    this.#child = null;
                }

                for ( const item of job.archives ) {
                    if ( !reported.has( item.source ) ) {
                        result.failed.push( { source: item.source, error } );
                    }
                }

                resolve( result );
            };

            const child = this.#fork( workerPath, [], {
                serviceName: 'EQ Nag log archive',
                stdio: 'pipe',
                execArgv: this.#isDev ? [ '--inspect=9231' ] : [],
            } );
            this.#child = child;

            // Counts short waits instead of using one long one, so the time the
            // computer was asleep doesn't count.
            const stallChecks = 10;
            let quietChecks = 0;
            const stallTimer = setInterval( () => {
                if ( ++quietChecks >= stallChecks ) {
                    this.#log.error( 'LogArchiver > The archive process stopped responding.' );
                    child.kill();
                    // Not left to the exit event: Windows can't end a process
                    // while it's waiting for a drive.
                    settle( 'The archive process stopped responding. The archive folder may be unavailable.' );
                }
            }, this.#stallMs / stallChecks );

            child.stdout?.on( 'data', data => this.#log.info( `LogArchiver > ${`${data}`.trimEnd()}` ) );
            child.stderr?.on( 'data', data => this.#log.error( `LogArchiver > ${`${data}`.trimEnd()}` ) );

            child.on( 'spawn', () => child.postMessage( { type: 'job', job } ) );

            child.on( 'message', message => {
                if ( settled || ( message?.jobId != null && message.jobId !== job.jobId ) ) {
                    return;
                }
                quietChecks = 0;

                switch ( message?.type ) {
                    case 'progress':
                        this.#onProgress( { completePercent: Math.min( message.percent ?? 0, 0.99 ), label: message.label } );
                        break;
                    case 'log':
                        ( this.#log[ message.level ] ?? this.#log.info ).call( this.#log, `LogArchiver > ${message.message}` );
                        break;
                    case 'archived':
                        reported.add( message.source );
                        result.archived.push( { source: message.source, output: message.output, bytes: message.bytes, sourceBytes: message.sourceBytes } );
                        break;
                    case 'archiveFailed':
                        reported.add( message.source );
                        result.failed.push( { source: message.source, error: message.error } );
                        break;
                    case 'done':
                        finished = true;
                        child.kill();
                        break;
                }
            } );

            child.on( 'exit', code => settle( finished ? 'The archive process gave no result for this log.' : `The archive process stopped (exit code ${code}).` ) );

            child.on( 'error', error => this.#log.error( 'LogArchiver > The archive process failed.', error ) );
        } );
    }

}

module.exports = { LogArchiver, archiveOutputPath, defaultArchiveFolder, everquestLogsFolder, workerPath };
