// Tries file operations again when another program is in the way.

/** How long to wait before each new try. */
const retryDelaysMs = [ 100, 250, 500, 1000 ];

/**
 * Runs a file operation, trying again if another program has the file open in a
 * way that blocks it. Antivirus and file indexers often do that for a moment.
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
        await new Promise( resolve => setTimeout( resolve, delay ) );
    }
    return await operation();
}

module.exports = { withRetries };
