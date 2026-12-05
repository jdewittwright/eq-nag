// What the settings screen needs for log backups: choosing the archive folder,
// starting a backup, and the history.

const { BrowserWindow, dialog, ipcMain } = require( 'electron' );
const { everquestLogsFolder } = require( './log-archiver' );
const { checkArchiveFolder } = require( './utilities/archive-folder' );

/**
 * @param {import('./data/user-preferences')} userPreferences The user preferences.
 * @param {() => Promise<import('./log-archiver').ArchiveResult>} backUpLogsNow Archives every watched log that isn't empty.
 */
function registerLogBackupHandlers( userPreferences, backUpLogsNow ) {

    // The latest backups, oldest first. The same channel sends the main window
    // the new history after each backup.
    ipcMain.handle( 'log:backup:history', () => userPreferences.logMaintenanceHistory );

    ipcMain.handle( 'log:backup:now', async () => {
        const { archived, failed } = await backUpLogsNow();
        return { archived: archived.length, failed: failed.length };
    } );

    // Where archives go when no folder is chosen. Null means each log's own folder.
    ipcMain.handle( 'log:backup:default-folder', () => everquestLogsFolder( userPreferences.everquestInstallFolder ) );

    ipcMain.handle( 'log:backup:check-folder',
        /**
         * Checks that archives can be written to a folder.
         *
         * @param {Electron.IpcMainInvokeEvent} event The event args.
         * @param {{folder: string, create?: boolean}} arg The folder, and whether to create it if it's missing.
         */
        ( event, arg ) => checkArchiveFolder( arg?.folder, { create: arg?.create === true } ) );

    ipcMain.handle( 'log:backup:browse',
        /**
         * Asks the user for a folder.
         *
         * @returns {Promise<string | null>} The folder, or null if the user cancelled.
         *
         * @param {Electron.IpcMainInvokeEvent} event The event args.
         * @param {string} [current] The folder to start in.
         */
        async ( event, current ) => {
            const result = await dialog.showOpenDialog( BrowserWindow.fromWebContents( event.sender ), {
                title: 'Select the folder for log archives',
                defaultPath: typeof current === 'string' && current.length > 0 ? current : undefined,
                properties: [ 'openDirectory', 'createDirectory' ],
            } );
            return result.canceled ? null : result.filePaths[ 0 ] ?? null;
        } );

}

module.exports = { registerLogBackupHandlers };
