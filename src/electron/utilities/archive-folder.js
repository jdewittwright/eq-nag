// Checks that log archives can be written to a folder.

const fsp = require( 'fs' ).promises;
const path = require( 'path' );

/** How long a folder can take to answer. A network drive that's gone can take very long. */
const answerTimeoutMs = 60 * 1000;

/**
 * @typedef {object} ArchiveFolderCheck
 * @property {'ok' | 'missing' | 'invalid'} status Missing means the folder doesn't exist, and could be created.
 * @property {string} folder The folder's path, tidied up.
 * @property {string} [error] What's wrong, unless the status is ok.
 */

/**
 * Tidies up a path the user typed or pasted. Explorer's "Copy as path" puts
 * quotes around it.
 *
 * @returns {string} The path, or an empty string if there isn't one.
 *
 * @param {unknown} folder The path.
 */
function cleanFolderPath( folder ) {
    const text = typeof folder === 'string' ? folder.trim().replace( /^"(.*)"$/, '$1' ).trim() : '';
    return text.length > 0 ? path.normalize( text ) : '';
}

/**
 * Checks that a folder exists and can be written to, by writing a small file and
 * deleting it again.
 *
 * @returns {Promise<ArchiveFolderCheck>} It never rejects.
 *
 * @param {unknown} folder The full path of the folder.
 * @param {object} [options]
 * @param {boolean} [options.create] Creates the folder if it doesn't exist.
 * @param {number} [options.timeoutMs] How long the folder can take to answer.
 */
async function checkArchiveFolder( folder, { create = false, timeoutMs = answerTimeoutMs } = {} ) {
    const cleaned = cleanFolderPath( folder );
    let timer;
    const timeout = new Promise( resolve => {
        timer = setTimeout( () => resolve( { status: 'invalid', folder: cleaned, error: `The folder ${cleaned} isn't responding.` } ), timeoutMs );
    } );
    try {
        return await Promise.race( [ checkCleanedFolder( cleaned, create ), timeout ] );
    } finally {
        clearTimeout( timer );
    }
}

/**
 * Does the checks for checkArchiveFolder.
 *
 * @returns {Promise<ArchiveFolderCheck>} It never rejects.
 *
 * @param {string} cleaned The folder's path, tidied up.
 * @param {boolean} create Creates the folder if it doesn't exist.
 */
async function checkCleanedFolder( cleaned, create ) {

    // Without a drive or a server, the path would depend on where Nag was started.
    if ( !/^([a-z]:\\|\\\\[^\\]+\\[^\\]+)/i.test( cleaned ) ) {
        return { status: 'invalid', folder: cleaned, error: 'Enter the full path of a folder, such as D:\\EverQuest Logs.' };
    }

    try {
        if ( create ) {
            await fsp.mkdir( cleaned, { recursive: true } );
        }
        if ( !( await fsp.stat( cleaned ) ).isDirectory() ) {
            return { status: 'invalid', folder: cleaned, error: `${cleaned} is a file, not a folder.` };
        }
    } catch ( error ) {
        return !create && error?.code === 'ENOENT'
            ? { status: 'missing', folder: cleaned, error: `The folder ${cleaned} doesn't exist.` }
            : { status: 'invalid', folder: cleaned, error: `The folder ${cleaned} can't be used: ${error?.message ?? error}` };
    }

    // The name is always the same, so the same problem always gives the same message.
    const testFile = path.join( cleaned, 'nag-write-test.tmp' );
    try {
        await fsp.writeFile( testFile, 'Nag can write to this folder.' );
    } catch ( error ) {
        return { status: 'invalid', folder: cleaned, error: `Nag can't write to ${cleaned}: ${error?.message ?? error}` };
    } finally {
        // If this fails, an empty test file is left behind, but archives can still be written.
        await fsp.rm( testFile, { force: true } ).catch( () => { } );
    }

    return { status: 'ok', folder: cleaned };
}

module.exports = { checkArchiveFolder, cleanFolderPath };
