// Archives log files into zip files.
//
// This runs in a utilityProcess started by LogArchiver (src/electron/log-archiver.js).
// It takes one job, archives each log into its own zip, reports each result, and
// is then ended by the main process. It never changes or deletes a source file;
// the main process does that once a log is archived.
//
// Job:            { jobId, archives: [ { source, entryName, output } ] }
// Messages sent:  { type: 'progress', jobId, source, percent, label }
//                 { type: 'log', level, message }
//                 { type: 'archived', jobId, source, output, bytes, sourceBytes }
//                 { type: 'archiveFailed', jobId, source, error }
//                 { type: 'done', jobId }

const fs = require( 'fs' );
const fsp = fs.promises;
const path = require( 'path' );
const zlib = require( 'zlib' );
const { Transform } = require( 'stream' );
const archiver = require( 'archiver' );
const { withRetries } = require( '../utilities/retry' );
const { readBackZip } = require( '../utilities/zip-reader' );

/** The shortest time between progress messages, in milliseconds. */
const progressInterval = 250;

/** How much of a log's progress is writing the zip. The rest is reading it back. */
const writeShare = 0.7;

/**
 * Writes one zip holding one entry, through a temporary file.
 *
 * @returns {Promise<{ crc: number, size: number }>} The CRC-32 and size of what was read from the source.
 *
 * @param {string} source The file to archive.
 * @param {string} entryName The name of the entry in the zip.
 * @param {string} tempPath The temporary file to write the zip to.
 * @param {(bytesRead: number) => void} onRead Called as the source is read.
 */
function writeZip( source, entryName, tempPath, onRead ) {
    return new Promise( ( resolve, reject ) => {
        let crc = 0;
        let size = 0;
        let failed = false;

        const input = fs.createReadStream( source );
        // Counts and checksums the bytes on their way into the zip.
        const counter = new Transform( {
            transform( chunk, encoding, callback ) {
                crc = zlib.crc32( chunk, crc );
                size += chunk.length;
                onRead( size );
                callback( null, chunk );
            },
        } );
        const output = fs.createWriteStream( tempPath, { flags: 'wx' } );
        const zip = archiver( 'zip' );

        const fail = error => {
            if ( failed ) return;
            failed = true;
            input.destroy();
            zip.abort();
            output.destroy();
            reject( error );
        };

        input.on( 'error', fail );
        output.on( 'error', fail );
        zip.on( 'error', fail );
        zip.on( 'warning', fail );
        output.on( 'close', () => {
            if ( !failed ) {
                resolve( { crc: crc >>> 0, size } );
            }
        } );

        zip.pipe( output );
        zip.append( input.pipe( counter ), { name: entryName } );
        zip.finalize().catch( fail );
    } );
}

/**
 * Asks Windows to write everything it still holds of a file to the disk, so a
 * power cut can't take the zip after the log is deleted.
 *
 * @param {string} file The full path of the file.
 */
async function flushToDisk( file ) {
    const handle = await withRetries( () => fsp.open( file, 'r+' ) );
    try {
        await handle.sync();
    } catch ( error ) {
        // Some network drives can't do this.
        if ( ![ 'EINVAL', 'ENOSYS', 'ENOTSUP', 'EPERM' ].includes( error?.code ) ) {
            throw error;
        }
    } finally {
        await handle.close();
    }
}

/**
 * Checks that the zip holds exactly the one entry, by unpacking it and comparing
 * it with what was read from the source.
 *
 * @param {string} zipPath The zip to check.
 * @param {string} entryName The name the entry should have.
 * @param {{ crc: number, size: number }} expected What was read from the source.
 * @param {(bytesRead: number) => void} onRead Called as the zip is unpacked.
 */
async function checkZip( zipPath, entryName, expected, onRead ) {
    const found = await readBackZip( zipPath, onRead );

    if ( found.name !== entryName ) {
        throw new Error( `The archive doesn't hold just ${entryName}: ${zipPath}` );
    }
    if ( found.size !== expected.size || found.crc !== expected.crc ) {
        throw new Error( `The archive doesn't match the log it was made from: ${zipPath}` );
    }
}

/**
 * Archives one log into its own zip. The zip is written to a temporary file,
 * checked, and only then given its final name. On failure, nothing is left
 * behind, and an existing file is never replaced.
 *
 * @returns {Promise<{ bytes: number, sourceBytes: number }>} The size of the zip, and of what was read from the source.
 *
 * @param {{ source: string, entryName: string, output: string }} item What to archive, and where.
 * @param {(fraction: number) => void} onProgress Called with how much of the work is done, from 0 to 1.
 */
async function archiveOne( item, onProgress ) {
    const { source, entryName, output } = item;
    const tempPath = `${output}.partial`;

    if ( fs.existsSync( output ) ) {
        throw new Error( `The archive already exists: ${output}` );
    }

    const total = ( await fsp.stat( source ) ).size;

    try {
        const fraction = bytes => total > 0 ? Math.min( bytes / total, 1 ) : 1;
        const read = await writeZip( source, entryName, tempPath, bytes => onProgress( fraction( bytes ) * writeShare ) );
        await flushToDisk( tempPath );
        await checkZip( tempPath, entryName, read, bytes => onProgress( writeShare + fraction( bytes ) * ( 1 - writeShare ) ) );

        if ( fs.existsSync( output ) ) {
            throw new Error( `The archive already exists: ${output}` );
        }
        await withRetries( () => fsp.rename( tempPath, output ) );

        return { bytes: ( await fsp.stat( output ) ).size, sourceBytes: read.size };

    } catch ( error ) {
        await fsp.rm( tempPath, { force: true } ).catch( () => { } );
        throw error;
    }
}

/**
 * Runs one job: archives each log in turn, and reports each result. One log
 * failing doesn't stop the others.
 *
 * @param {{ jobId: string, archives: { source: string, entryName: string, output: string }[] }} job The job.
 * @param {(message: object) => void} send Sends a message to the main process.
 */
async function runJob( job, send ) {
    const jobId = job?.jobId;
    const archives = Array.isArray( job?.archives ) ? job.archives : [];
    let lastProgress = 0;

    for ( let i = 0; i < archives.length; i++ ) {
        const item = archives[ i ];
        const label = path.basename( item?.source ?? '' );

        const progress = ( fraction, force ) => {
            const now = Date.now();
            if ( force || now - lastProgress >= progressInterval ) {
                lastProgress = now;
                send( { type: 'progress', jobId, source: item?.source, percent: ( i + fraction ) / archives.length, label } );
            }
        };

        try {
            progress( 0, true );
            send( { type: 'log', level: 'info', message: `Archiving ${item.source} to ${item.output}` } );

            const { bytes, sourceBytes } = await archiveOne( item, fraction => progress( fraction, false ) );

            send( { type: 'archived', jobId, source: item.source, output: item.output, bytes, sourceBytes } );
            send( { type: 'log', level: 'info', message: `Archived ${item.source} to ${item.output} (${bytes} bytes)` } );

        } catch ( error ) {
            send( { type: 'archiveFailed', jobId, source: item?.source, error: `${error?.message ?? error}` } );
            send( { type: 'log', level: 'error', message: `Could not archive ${item?.source}: ${error?.stack ?? error}` } );
        }
    }

    send( { type: 'done', jobId } );
}

// When started as a utilityProcess, wait for the job.
if ( process.parentPort ) {
    const send = message => process.parentPort.postMessage( message );

    process.parentPort.once( 'message', async ( { data } ) => {
        if ( data?.type === 'job' ) {
            await runJob( data.job, send ).catch( error => {
                send( { type: 'log', level: 'error', message: `The archive job stopped: ${error?.stack ?? error}` } );
            } );
        }
        // The main process ends this process once it has the results. This is
        // only a fallback, in case that doesn't happen.
        setTimeout( () => process.exit( 0 ), 5000 );
    } );
}

module.exports = { runJob, archiveOne };
