const { app, BrowserWindow, dialog, ipcMain, screen } = require( "electron" );
const fs = require('fs');
const path = require( 'path' );
const fsp = fs.promises;
const CharacterDatabaseStore = require( './data/character-database' );
const { CharacterModel } = require( './data/models/character' );
const _ = require( 'lodash' );
const UserPreferencesStore = require( "./data/user-preferences" );
const log = require( 'electron-log' );
const ForwardRef = require( './forward-ref' );
const { SimulationProgress } = require( "./data/models/common" );
const { isSuspect } = require( "./utilities/regex-safety" );
const { LogArchiver } = require( "./log-archiver" );
const { registerLogBackupHandlers } = require( "./log-backup-ipc" );
const { LogMaintenance } = require( "./log-maintenance" );
const CombatDatabase = require( "./data/combat-database" );
const customAlphabet = require( 'nanoid' ).customAlphabet;
const alphabet = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const nanoid = customAlphabet( alphabet, 16 );

class LogWatcherMeta {
    /** @type {BrowserWindow|null} */
    window;

    /** @type {string} */
    logFile;

    /** @type {number} */
    logSize;

    /** @type {number} */
    nullAttemptCount;

    /** @type {CharacterModel} */
    model;

    /** @type {number} */
    intervalId;

    /** @type {number[]} The times that this log watcher stopped responding. */
    hangTimes;

    /** @type {boolean} True if this log watcher keeps hanging, and shouldn't be restarted. */
    hangBlocked;
}

class CombatWatcherMeta {
    /** @type {BrowserWindow|null} */
    window;

    /** @type {string} */
    characterId;

    /** @type {CharacterModel | undefined | null} */
    character;
}

/** @type {Record<string, LogWatcherMeta>} Dictionary of log watcher windows. */
var logWatchers = {};

/** @type {any[]} The latest list of triggers. */
var latestTriggers = [];

const watchdogIntervalMs = 5 * 1000;
/** A log watcher that misses this many pings in a row is hung. */
const watchdogMissedPingLimit = 6;
/** A log watcher that hangs this many times in the time window isn't restarted. */
const watchdogHangLimit = 3;
const watchdogHangWindowMs = 10 * 60 * 1000;

/** @type {boolean} */
var userSelectedCombatWatcher = false;

/** @type {CombatWatcherMeta} */
var combatWatcher = {
    window: null,
    characterId: null,
    character: null,
    server: null,
};

let cwReady = false;
/** @type {(() => void) | undefined} */
let cwOnDomReady;

/** @type {ForwardRef<BrowserWindow>} */
let mainWinRef = undefined;

/** @type {number} The duration to wait between checking for activity on a log file. */
const checkInterval = 5 * 1000;

/** @type {number} The duration to wait for no log file updates before closing the log file watcher. */
const killTime = 5 * 60 * 1000;

/** @type {number} If the log file has no updates in the given number of checks, then kill the log watcher window. */
const killAfterNAttempts = killTime / checkInterval;

class LogBootstrapper {

    /** @type {LogMaintenance} */
    #maintenance = null;

    /** @type {boolean} */
    get isBackupProcessing() {
        return this.#maintenance?.isBusy === true;
    }

    /** Waits until no log backup is going or waiting. */
    async whenBackupDone() {
        await this.#maintenance?.whenIdle();
    }

    /** @type {(character: string) => void} */
    onLogWatcherWindowClosed = undefined;

    /** @type {(entry: import('./data/models/common').LogMaintenanceHistory) => void} Called when there's a failed log backup to tell the user about. */
    onLogBackupFailed = undefined;










    /**
     * Begins the process of checking and running log file watchers.
     * 
     * @param {ForwardRef<BrowserWindow>} mainWindowRef The main window of the application.
     * @param {boolean} isDev Sets up the log watcher window for development environment if true.
     * @param {CharacterDatabaseStore} characterDatabase The character database.
     * @param {() => void} sendTick The send tick method.
     * @param {UserPreferencesStore} userPreferences The user preferences store.
     * @param {(error: Error) => void} appLogException The application log exception method.
     * @param {CombatDatabase} combatDb The combat database store.
     */
    boostrapLogWatchers( mainWindowRef, isDev, characterDatabase, sendTick, userPreferences, appLogException, combatDb ) {

        mainWinRef = mainWindowRef;
        const archiver = new LogArchiver( {
            isDev,
            log,
            onProgress: progress => {
                const mainWindow = mainWindowRef?.reference;
                if ( mainWindow && !mainWindow.isDestroyed() ) {
                    mainWindow.webContents.send( 'archive:progress', progress );
                }
            },
        } );
        this.#maintenance = new LogMaintenance( {
            preferences: userPreferences,
            archiver,
            log,
            getLogFiles: () => characterDatabase.getAll().map( chr => chr.logFile ),
            onRenamed: logFile => {
                // The new log starts from empty, so nothing in it has been read.
                for ( const meta of Object.values( logWatchers ) ) {
                    if ( meta.logFile?.toLowerCase() === logFile.toLowerCase() ) {
                        meta.logSize = 0;
                    }
                }
            },
            onFinished: () => {
                const mainWindow = mainWindowRef?.reference;
                if ( mainWindow && !mainWindow.isDestroyed() ) {
                    mainWindow.webContents.send( 'log:backup:history', userPreferences.logMaintenanceHistory );
                }
            },
            onFailed: entry => this.onLogBackupFailed?.( entry ),
        } );
        registerLogBackupHandlers( userPreferences, () => this.backUpLogsNow() );

        ipcMain.on( 'app:clear-log-history', ( event ) => {
            for ( let key in logWatchers ) {
                if ( logWatchers.hasOwnProperty( key ) && logWatchers[ key ].window != null ) {
                    logWatchers[ key ].window.webContents.send( 'app:clear-log-history', undefined );
                }
            }
        } );
        
        ipcMain.on( 'tick', ( event, tickData ) => {
            for ( let key in logWatchers ) {
                if ( logWatchers.hasOwnProperty( key ) && logWatchers[ key ].window != null ) {
                    logWatchers[ key ].model = characterDatabase.find( key );
                    tickData.characterModel = logWatchers[ key ].model;
                    logWatchers[ key ].window.webContents.send( 'tick', tickData );
                }
            }
            sendTickToCombatWatcher( tickData );
        } );

        ipcMain.on( 'log:send:raw', function ( event, data ) {
            for ( let key in logWatchers ) {
                if ( logWatchers.hasOwnProperty( key ) && logWatchers[ key ].window != null ) {
                    logWatchers[ key ].window.webContents.send( 'log:parse:raw', data );
                    break;
                }
            }
            combatWatcher.window?.webContents.send( 'log:parse:raw', data );
        } );

        ipcMain.on( 'log:simulate:file', function ( event, data ) {
            for ( let key in logWatchers ) {
                if ( logWatchers.hasOwnProperty( key ) && logWatchers[ key ].window != null ) {
                    logWatchers[ key ].window.webContents.send( 'log:simulate:file', data );
                    break;
                }
            }
            combatWatcher.window?.webContents.send( 'log:simulate:file', data );
        } );

        ipcMain.on( 'log:store:variable', function ( event, data ) {
            for ( let key in logWatchers ) {
                if ( logWatchers.hasOwnProperty( key ) && logWatchers[ key ].window != null ) {
                    logWatchers[ key ].window.webContents.send( 'log:store:variable', data );
                }
            }
        } );

        ipcMain.on( 'log:store:scalar-variable', function ( event, data ) {
            for ( let key in logWatchers ) {
                if ( logWatchers.hasOwnProperty( key ) && logWatchers[ key ].window != null ) {
                    logWatchers[ key ].window.webContents.send( 'log:store:scalar-variable', data );
                }
            }
        } );

        // TODO: Extend simulation to the combat watcher as well.
        ipcMain.on( 'log:simulate:begin',
            /**
             * Runs the simulation.
             * 
             * @param {Electron.IpcMainEvent} event Electron event args.
             * @param {{ lines: string[], characterId: string, lineIndex: number|null }} data The data to simulate.
             */
            function ( event, data ) {
                
                let powerSaveBlockerId = null;
                const powerSaveBlocker = require( 'electron' ).powerSaveBlocker;

                // Prevent the system from suspending while simulating.
                powerSaveBlockerId = powerSaveBlocker.start( 'prevent-app-suspension' );

                let simulationId = nanoid();
                let simData = {
                    lines: data.lines,
                    lineIndex: data.lineIndex,
                    simulationId: simulationId,
                };

                // Create a clean up function that unregisters the sim events.
                const cleanUp = function () {
                    ipcMain.removeAllListeners( `log:simulation:${simulationId}:progress` );
                    ipcMain.removeAllListeners( `log:simulation:${simulationId}:pause` );
                    ipcMain.removeAllListeners( `log:simulation:${simulationId}:resume` );
                    ipcMain.removeAllListeners( `log:simulation:${simulationId}:stop` );
                    ipcMain.removeAllListeners( `log:simulation:${simulationId}:lines` );

                    combatWatcher.window?.webContents.send( 'log:simulate:end', {} );
                    event.sender?.send( `simulation:${simulationId}:progress`, { isComplete: true, completePercent: 100, label: 'Simulation complete' } );
                    
                    logWatchers[ data.characterId ].window.setAlwaysOnTop( false );
                    
                    if ( powerSaveBlocker.isStarted( powerSaveBlockerId ) ) {
                        powerSaveBlocker.stop( powerSaveBlockerId );
                    }
                };

                ipcMain.on( `log:simulation:${simulationId}:lines`,
                    /**
                     * @param {Electron.IpcMainEvent} childEvent Electron event args.
                     * @param {{lines: string[], padTime: number}} lines 
                     */
                    function ( childEvent, lines ) {
                        combatWatcher.window?.webContents.send( 'log:simulate:lines', lines );
                    } );
                    
                // Setup sim events that handle progress and control.

                ipcMain.on( `log:simulation:${simulationId}:progress`,
                    /**
                     * Handles passing progress data to the user window.
                     * 
                     * @param {Electron.IpcMainEvent} childEvent Electron event args.
                     * @param {SimulationProgress} data The sim progress data.
                     */
                    function ( childEvent, data ) {
                        // Executed when log watcher window sends progress.
                        event.sender?.send( `simulation:${simulationId}:progress`, data );

                        if ( data.isComplete ) {
                            cleanUp();
                        }
                    } );

                ipcMain.on( `log:simulation:${simulationId}:pause`,
                    /**
                     * Passes pause event to the log watcher window.
                     * 
                     * @param {Electron.IpcMainEvent} childEvent Electron event args.
                     */
                    function ( childEvent ) {
                        // Executed when user pauses sim.
                        logWatchers[ data.characterId ].window.webContents.send( `log:simulation:${simulationId}:pause` );
                    } );

                ipcMain.on( `log:simulation:${simulationId}:resume`,
                    /**
                     * Passes resume event to the log watcher window.
                     * 
                     * @param {Electron.IpcMainEvent} childEvent Electron event args.
                     * @param {number|null} lineNumber The line number to resume from.
                     */
                    function ( childEvent, lineNumber ) {
                        // Executed when user resumes sim.
                        logWatchers[ data.characterId ].window.webContents.send( `log:simulation:${simulationId}:resume`, lineNumber );
                    } );

                ipcMain.on( `log:simulation:${simulationId}:stop`,
                    /**
                     * Passes stop event to the log watcher window.
                     * 
                     * @param {Electron.IpcMainEvent} childEvent Electron event args.
                     */
                    function ( childEvent ) {
                        // Executed when user stops sim.
                        logWatchers[ data.characterId ].window.webContents.send( `log:simulation:${simulationId}:stop` );
                    } );
                
                ipcMain.on( `log:simulation:${simulationId}:stopped`,
                    /**
                     * Passes stop event to the user window.
                     * 
                     * @param {Electron.IpcMainEvent} childEvent Electron event args.
                     */
                    ( childEvent ) => {
                        cleanUp();
                    } );

                let _chr = characterDatabase.find( data.characterId );

                if ( _chr && logWatchers[ _chr.characterId ].window == null ) {
                    let _stats = fs.existsSync( _chr.logFile ) ? fs.statSync( _chr.logFile ) : null;

                    // If the window has not been engaged, then open it. // TODO: Start up a log watcher when simulating. Even allow a charcter to be selected from a list.
                    logWatchers[ _chr.characterId ].window = startLogWatcherWindow( _chr.logFile, isDev, sendTick, _chr, logWatchers[ _chr.characterId ].logSize > ( _stats?.size ?? 0 ) ? 0 : logWatchers[ _chr.characterId ].logSize );
            
                    // Notify the main window.
                    mainWindowRef.reference.webContents.send( 'log:character:activated', _chr.characterId );
                
                    logWatchers[ _chr.characterId ].window.webContents.once( 'dom-ready', () => {
                        logWatchers[ _chr.characterId ].window.webContents.send( 'log:simulate:begin', simData );
                        logWatchers[ _chr.characterId ].window.setAlwaysOnTop( true );
                        logWatchers[ _chr.characterId ].simulating = true;
                    } );

                } else {
                    logWatchers[ _chr.characterId ].window.webContents.send( 'log:simulate:begin', simData );
                    logWatchers[ _chr.characterId ].window.setAlwaysOnTop( true );
                    logWatchers[ _chr.characterId ].simulating = true;
                }

                combatWatcher.window?.webContents.send( 'log:simulate:begin', {} );
                event.sender?.send( 'log:simulate:begin', simData.simulationId );
            } ); // ipcMain 'log:simulate:begin'

        // TODO: I think this is unused.
        ipcMain.on( 'log:simulate:lines', function ( event, data ) {
            for ( let key in logWatchers ) {
                if ( logWatchers.hasOwnProperty( key ) && logWatchers[ key ].window != null ) {
                    logWatchers[ key ].window.webContents.send( 'log:simulate:lines', data );
                    logWatchers[ key ].simulating = true;
                    break;
                }
            }

            
            if ( !_.some( logWatchers, f => f.simulating ) ) {
                let characters = characterDatabase.getAll();
                let _chr = characters[ 0 ];
                if ( logWatchers[ _chr.characterId ].window == null ) {
                    let _stats = fs.existsSync( _chr.logFile ) ? fs.statSync( _chr.logFile ) : null;

                    // If the window has not been engaged, then open it. // TODO: Start up a log watcher when simulating. Even allow a charcter to be selected from a list.
                    logWatchers[ _chr.characterId ].window = startLogWatcherWindow( _chr.logFile, isDev, sendTick, _chr, logWatchers[ _chr.characterId ].logSize > ( _stats?.size ?? 0 ) ? 0 : logWatchers[ _chr.characterId ].logSize );
                
                    // Notify the main window.
                    mainWindowRef.reference.webContents.send( 'log:character:activated', _chr.characterId );
                    
                    logWatchers[ _chr.characterId ].window.webContents.once( 'dom-ready', () => {
                        logWatchers[ _chr.characterId ].window.webContents.send( 'log:simulate:lines', data );
                        logWatchers[ _chr.characterId ].simulating = true;
                    } );

                } else {
                    // logWatchers[ _chr.characterId ].window.webContents.once( 'dom-ready', () => {
                    logWatchers[ _chr.characterId ].window.webContents.send( 'log:simulate:lines', data );
                    logWatchers[ _chr.characterId ].simulating = true;
                    // } );
                }

            }
        } );

        ipcMain.on( 'log:simulate:done', function ( event, characterId ) {
            if ( logWatchers.hasOwnProperty( characterId ) ) {
                logWatchers[ characterId ].simulating = false;
            }
        } );

        ipcMain.on( 'log:destroy:component', function ( event, instanceId ) {
            for ( let key in logWatchers ) {
                if ( logWatchers.hasOwnProperty( key ) && logWatchers[ key ].window != null ) {
                    logWatchers[ key ].window.webContents.send( 'component:destroy', instanceId );
                }
            }
        } );

        ipcMain.on( 'log:speak:phrase', function ( event, data ) {
            for ( let key in logWatchers ) {
                if ( logWatchers.hasOwnProperty( key ) && logWatchers[ key ].window != null ) {
                    logWatchers[ key ].window.webContents.send( 'log:speak:phrase', data );
                    // We only need to send this to one log watcher window. It's not hacky!
                    break;
                }
            }
        } );

        ipcMain.on( 'log:action:execute-sub-action', function ( event, data ) {
            for ( let key in logWatchers ) {
                if ( logWatchers.hasOwnProperty( key ) && logWatchers[ key ].window != null ) {
                    logWatchers[ key ].window.webContents.send( 'log:action:execute-sub-action', data );
                }
            }
        } );
        
        let characters = characterDatabase.getAll();
        characters.forEach( chr => {
            this.startWatcher( mainWindowRef, chr, isDev, characterDatabase, sendTick ).then( () => { } );
        } );

        characterDatabase.onCharacterCreated( chr => {
            this.startWatcher( mainWindowRef, chr, isDev, characterDatabase, sendTick ).then( () => { } );
        } );

        characterDatabase.onCharacterRemoved( chr => {
            if ( logWatchers.hasOwnProperty( chr.characterId ) ) {
                if ( logWatchers[ chr.characterId ].window != null ) {
                    logWatchers[ chr.characterId ].window.close();
                    logWatchers[ chr.characterId ].window = null;

                    if ( this.onLogWatcherWindowClosed ) {
                        this.onLogWatcherWindowClosed( chr.characterId );
                    }
                }

                clearInterval( logWatchers[ chr.characterId ].intervalId );

                delete logWatchers[ chr.characterId ];
            }
        } );

        ipcMain.on( 'log:clear-all:done', function ( event, instanceId ) {
            for ( let key in logWatchers ) {
                if ( logWatchers.hasOwnProperty( key ) && logWatchers[ key ].window != null ) {
                    logWatchers[ key ].window.webContents.send( 'log:clear-all:done', null );
                }
            }
        } );

        ipcMain.on( 'combat:character:change',
            /**
             * @param {Electron.IpcMainEvent} event The event args.
             * @param {string} characterId The character id.
             */
            async ( event, characterId ) => {
                const character = characterDatabase.find( characterId );
                if ( character ) {
                    // A missing log is normal after a backup, until EverQuest writes its next
                    // line. The combat watcher waits for it, and reads it from its start.
                    let _stats = await fsp.stat( character.logFile ).catch( () => null );
                    userSelectedCombatWatcher = true;
                    changeCombatCharacter( character, _stats?.size ?? 0, sendTick );
                }
            } );
        
        ipcMain.on( 'combat-database:add:pet',
            /**
             * Handles the add-pet event.
             * 
             * @param {Electron.IpcMainEvent} event The event args.
             * @param {{petName: string, ownerName: string, serverName: string, forcePet: boolean}} data The data.
             */
            ( event, data ) => {
                if ( combatWatcher.window && combatWatcher.character?.server === data.serverName ) {
                    // If the active combat watcher is for the same server, then we must send this to the combat watcher.
                    combatWatcher.window.webContents.send( 'combat-database:add:pet', data );
                    event.sender.send( 'combat-database:add:pet', true );

                } else {
                    // Otherwise, we need to add the pet to the combat database ourselves.
                    console.log( `CombatBootstrap > Adding pet: ${data.petName} owned by ${data.ownerName} on server ${data.serverName}` );
                    const serverModel = combatDb.getOrInitServer( data.serverName );

                    if ( !serverModel ) {
                        appLogException( new Error( `Failed to get server model for server: ${data.serverName}` ), true );
                        return;
                    }

                    const petName = data.petName.trim();
                    const ownerName = data.ownerName.trim();

                    // If the pet leader is not in the players list, add them.
                    if ( serverModel.verifiedPlayers.indexOf( ownerName ) === -1 ) {
                        serverModel.verifiedPlayers.push( ownerName );
                    }

                    // Determine if this is an NPC pet (charm).
                    const isNpc = !data.forcePet && petName.indexOf( ' ' ) > -1;
                    if ( isNpc && serverModel.verifiedNpcs.indexOf( petName ) === -1 ) {
                        serverModel.verifiedNpcs.push( petName );
                    }

                    const petIdx = serverModel.verifiedPets.indexOf( petName );
                    if ( petIdx === -1 && !isNpc ) {
                        // Add this pet to the pets list, if it's not an NPC pet.
                        serverModel.verifiedPets.push( petName );
                        
                    } else if ( isNpc && petIdx > -1 ) {
                        // If it's already in the pet list as an NPC, then remove it from the pet list.
                        serverModel.verifiedPets.splice( petIdx, 1 );
                        
                    }
                
                    if ( serverModel.petOwners[ petName ] !== ownerName ) {
                        serverModel.petOwners[ petName ] = ownerName;
                    }
                    
                    // Save the server model.
                    combatDb.putServer( serverModel ).then( () => {
                        log.info( `CombatBootstrap > Added pet: ${petName} owned by ${ownerName} on server ${data.serverName}` );
                        event.sender.send( 'combat-database:add:pet', true );

                    } ).catch( error => {
                        log.error( `CombatBootstrap > Failed to add pet: ${petName} owned by ${ownerName} on server ${data.serverName}`, error );
                        appLogException( error, true );
                        event.sender.send( 'combat-database:add:pet', false );

                    } );
                }
            } );

        startCombatWatcherWindow( isDev );
        this.#maintenance.start();
    }










    /**
     * Archives every watched log that isn't empty.
     *
     * @returns {Promise<import('./log-archiver').ArchiveResult>} Which logs were archived, and which weren't. It never rejects.
     */
    backUpLogsNow() {
        return this.#maintenance.backUpNow();
    }










    /**
     *  Starts watching for changes in the given character data.
     * 
     * @param {ForwardRef} mainWindowRef The main window of the application.
     * @param {CharacterModel} chr The character to watch.
     * @param {boolean} isDev Sets up the log watcher window for development environment if true.
     * @param {CharacterDatabaseStore} characterDatabase The character database.
     * @param {function} sendTick The send tick method.
     */
    async startWatcher( mainWindowRef, chr, isDev, characterDatabase, sendTick ) {
        let characterId = chr.characterId;
        let startingStats = await fsp.stat( chr.logFile ).catch( () => null );
        logWatchers[ characterId ] = {
            /** @type {BrowserWindow} */
            window: null,
            logFile: chr.logFile,
            logSize: startingStats == null ? 0 : startingStats.size,
            nullAttemptCount: 0,
            model: chr,
        };

        const checkFn = async () => {

            // Ensure we have the latest information.
            let _chr = characterDatabase.find( characterId );
            // The log is missing after a backup, until EverQuest writes its next line.
            let _stats = await fsp.stat( _chr.logFile ).catch( () => null );
            
            if ( _chr.logFile !== logWatchers[ characterId ].logFile ) {

                // The log file changed by the user, update the statistics.
                logWatchers[ characterId ].logFile = _chr.logFile;
                logWatchers[ characterId ].logSize = _stats == null ? 0 : _stats.size;

                // Reset the null attempt count.
                logWatchers[ characterId ].nullAttemptCount = 0;

                if ( logWatchers[ characterId ].window != null ) {
                    // Update the window if it exists.
                    logWatchers[ characterId ].window.send( 'log:changed', _chr.logFile );
                }

            }

            if ( _stats != null && _stats.size !== logWatchers[ characterId ].logSize ) {

                // Reset the null attempt count.
                logWatchers[ characterId ].nullAttemptCount = 0;

                if ( logWatchers[ characterId ].window == null && !logWatchers[ characterId ].hangBlocked ) {

                    // If the window has not been engaged, then open it. // TODO: Start up a log watcher when simulating. Even allow a charcter to be selected from a list.
                    logWatchers[ characterId ].window = startLogWatcherWindow( _chr.logFile, isDev, sendTick, _chr, logWatchers[ characterId ].logSize > _stats.size ? 0 : logWatchers[ characterId ].logSize );
                    
                    // Notify the main window.
                    mainWindowRef.reference.webContents.send( 'log:character:activated', characterId );

                }
                
            } else if ( logWatchers[ characterId ].window != null ) {

                // Increment the null attempt count.
                logWatchers[ characterId ].nullAttemptCount += 1;

                // Keep the combat watcher alive, even after null checks, if
                // the user has manually selected a combat watcher.  We'll still 
                // keep counting the null checks, if the user changes the combat 
                // watcher we can immediately kill this log watcher.
                const block = userSelectedCombatWatcher && characterId === combatWatcher?.characterId;

                // If after # of attempts without seeing any changes in the log
                // file, then kill the process.
                if (  !block && !logWatchers[ characterId ].simulating && logWatchers[ characterId ].nullAttemptCount >= killAfterNAttempts ) {
                    
                    logWatchers[ characterId ].window.send( 'log:check:pulse', null );
                    ipcMain.once( 'log:pulse', function ( e, alive ) {
                        if ( !alive ) {
                            
                            // Notify the main window.
                            mainWindowRef.reference.webContents.send( 'log:character:deactivated', characterId );

                            if ( logWatchers[ characterId ].window != null && !logWatchers[ characterId ].window.isDestroyed() ) {
                                logWatchers[ characterId ].window.close();
                                logWatchers[ characterId ].window = null;

                                if ( this.onLogWatcherWindowClosed ) {
                                    this.onLogWatcherWindowClosed( characterId );
                                }
                            }

                        }
                    } );

                }
            }

            logWatchers[ characterId ].model = _chr;
            logWatchers[ characterId ].logSize = _stats == null ? 0 : _stats.size;

            if ( _stats != null ) {
                this.#maintenance.checkSize( _chr.logFile, _stats.size );
            }

        }

        logWatchers[ characterId ].intervalId = setInterval( () => checkFn().then( () => { } ), checkInterval );

    }










    /**
     * Unloads all running processes and closes log watcher windows.
     */
    async unload() {

        if ( combatWatcher ) {
            // We need to close the combat watcher window on our terms at this point.
            combatWatcher.characterId = null;
            combatWatcher.character = null;
        }

        for ( let key in logWatchers ) {
            if ( logWatchers.hasOwnProperty( key ) ) {
                if ( logWatchers[ key ].window != null && !logWatchers[ key ].window.isDestroyed() ) {
                    logWatchers[ key ].window.close();
                    logWatchers[ key ].window = null;

                    if ( this.onLogWatcherWindowClosed ) {
                        this.onLogWatcherWindowClosed( key );
                    }
                }

                clearInterval( logWatchers[ key ].intervalId );
            }
        }

        await this.closeCombatWatcher();

        // Ends a running log backup. Logs it hadn't finished are picked up when
        // Nag starts again.
        this.#maintenance?.stop();

    }









    
    /**
     * Closes the combat watcher window.
     * 
     * @returns {Promise<void>} A promise that resolves when the combat watcher window is closed.
     */
    closeCombatWatcher() {
        return new Promise( ( resolve, reject ) => {
            if ( !combatWatcher?.window || combatWatcher.window.isDestroyed() ) {
                resolve();
                return;

            } else {

                combatWatcher?.window.webContents.send( 'log:combat:unload', null );
                
                ipcMain.once( 'log:combat:unloaded', () => {
                    combatWatcher.window?.close();
                    resolve();
                } );

                return;
            }
        } );
    }










    /**
     * Sends a tick to all log watcher windows.
     * 
     * @param {any} tickData The data for the tick
     * @param {CharacterDatabaseStore} characterDatabase The character database.
     */
    tick( tickData, characterDatabase ) {
        latestTriggers = tickData.triggers ?? latestTriggers;
        for ( let key in logWatchers ) {
            if ( logWatchers.hasOwnProperty( key ) && logWatchers[ key ].window != null ) {
                logWatchers[ key ].model = characterDatabase.find( key );
                tickData.characterModel = logWatchers[ key ].model;
                logWatchers[ key ].window.webContents.send( 'tick', tickData );
            }
        }
        sendTickToCombatWatcher( tickData );
    }










    /**
     * Sends the event to each log watcher window.
     * 
     * @param {string} channel The comms channel.
     * @param {string} value The event value.
     */
    sendToEach( channel, value ) {
        for ( let key in logWatchers ) {
            if ( logWatchers.hasOwnProperty( key ) && logWatchers[ key ].window != null ) {
                logWatchers[ key ].window.webContents.send( channel, value );
            }
        }
    }










    /**
     * Sends the event to each log watcher window.
     * 
     * @param {string} channel The comms channel.
     * @param {string} value The event value.
     */
    sendToCombatWatcher( channel, value ) {
        combatWatcher.window?.webContents.send( channel, value );
    }

}










/**
 * The settings for the hidden windows that watch logs.  (Log backups run in a
 * utilityProcess instead; see log-archiver.js.)
 *
 * Their code runs in a preload, which keeps Node access, while the page itself
 * gets none: context isolation keeps the page from reaching the preload, and
 * the pages load no scripts.  Chat lines come from other players, so anything
 * that ends up in these pages' DOM can't run code with Node access.
 *
 * @param {'log-watcher' | 'combat-watcher'} worker The worker's preload name.
 * @param {boolean} isDev Allows the dev tools if true.
 * @returns {Electron.WebPreferences}
 */
function workerWebPreferences( worker, isDev ) {
    return {
        nodeIntegration: false,
        contextIsolation: true,
        // The preload needs Node to read the log files, which the sandbox would block.
        sandbox: false,
        webSecurity: true,
        // Otherwise Chromium limits their timers to once a second while the windows
        // are covered or minimized, which delays every trigger.  In development the
        // windows are shown, so EverQuest covers them.
        backgroundThrottling: false,
        preload: path.join( __dirname, 'preloaders', `${worker}.js` ),
        devTools: isDev === true,
    };
}










/**
 * Starts a new log watcher window for the specified log file.
 * 
 * @param {string} logFile The full path to the log file.
 * @param {boolean} isDev Sets up the log watcher window for development environment if true.
 * @param {() => void} sendTick The send tick method.
 * @param {CharacterModel} character The character to watch.
 * @param {number} logPosition The position the log watcher should start processing log entries.
 */
function startLogWatcherWindow( logFile, isDev, sendTick, character, logPosition ) {
    let logWatcherWindow = new BrowserWindow( {
        //   width: 800,
        //   height: 600,
        show: isDev === true,
        webPreferences: workerWebPreferences( 'log-watcher', isDev ),
    } );
    logWatcherWindow.webContents.openDevTools( { mode: 'undocked' } );
    // URLSearchParams encodes every value, so a log path containing &, #, + or % arrives intact.
    const query = new URLSearchParams( { character: JSON.stringify( character ), logPosition: `${logPosition}` } );
    logWatcherWindow.loadURL( `file://${__dirname}/threads/log-watcher.html?${query}` );

    logWatcherWindow.on( 'closed', async () => {
        logWatcherWindow = null;
        
        if ( combatWatcher.characterId === character.characterId ) {
            // If there is still a character being watched, then start the combat watcher for that character.
            for ( let key in logWatchers ) {
                if ( logWatchers.hasOwnProperty( key ) && logWatchers[ key ].window != null ) {
                    changeCombatCharacter( logWatchers[ key ].model, logWatchers[ key ].logSize, sendTick );
                    break;
                }
            }
        }
    } );

    logWatcherWindow.webContents.once( 'dom-ready', () => {
        logWatcherWindow.webContents.send( 'log:changed', logFile );
        sendTick();
    } );
    watchForHang( logWatcherWindow, character );
    logWatcherWindow.setPosition( 100, 500 );

    if ( combatWatcher?.character == null ) {
        changeCombatCharacter( character, logPosition, sendTick );
    }

    return logWatcherWindow;
}










/**
 * Sends the tick to the combat watcher, which doesn't use the list of triggers.
 *
 * @param {any} tickData The tick data.
 */
function sendTickToCombatWatcher( tickData ) {
    combatWatcher.window?.webContents.send( 'tick', { ...tickData, triggers: undefined, folders: undefined } );
}










/**
 * Closes the log watcher window if it stops responding, which a slow regular
 * expression in a trigger can cause.  The next line in the log file starts a
 * new one that begins at the end of the file, so it doesn't repeat the same work.
 *
 * @param {BrowserWindow} window The log watcher window.
 * @param {CharacterModel} character The character being watched.
 */
function watchForHang( window, character ) {
    // The page gets extra time to load before its first reply.
    let missedPings = -watchdogMissedPingLimit;

    window.webContents.ipc.on( 'log:watchdog:pong', () => {
        missedPings = 0;
    } );

    const intervalId = setInterval( () => {
        if ( window.isDestroyed() ) {
            clearInterval( intervalId );
            return;
        }

        if ( !logWatchers[ character.characterId ]?.simulating && ++missedPings >= watchdogMissedPingLimit ) {
            clearInterval( intervalId );
            onLogWatcherHung( window, character );
            return;
        }

        window.webContents.send( 'log:watchdog:ping' );
    }, watchdogIntervalMs );

    window.on( 'closed', () => clearInterval( intervalId ) );
}










/**
 * Closes the hung log watcher, and stops restarting it if it keeps hanging.
 *
 * @param {BrowserWindow} window The log watcher window.
 * @param {CharacterModel} character The character being watched.
 */
function onLogWatcherHung( window, character ) {
    const meta = logWatchers[ character.characterId ];
    const now = Date.now();

    log.error( `[LogBootstrap] The log watcher for ${character.name} stopped responding.` );

    // Cleared first, because nothing should use this window once closing it starts.
    if ( meta ) {
        meta.window = null;
    }

    // The renderer process is stuck, so it has to be ended instead of asked to close.
    window.webContents.forcefullyCrashRenderer();
    window.destroy();

    if ( !meta ) {
        return;
    }

    meta.hangTimes = ( meta.hangTimes ?? [] ).filter( time => now - time < watchdogHangWindowMs ).concat( now );
    mainWinRef?.reference?.webContents.send( 'log:character:deactivated', character.characterId );

    if ( meta.hangTimes.length >= watchdogHangLimit ) {
        meta.hangBlocked = true;

        const suspects = latestTriggers.filter( isSuspect ).map( trigger => `- ${trigger.name}` );
        dialog.showMessageBox( {
            type: 'warning',
            title: 'Nag',
            message: `Triggers for ${character.name} have been turned off`,
            detail: `They stopped responding ${meta.hangTimes.length} times in 10 minutes, which is usually caused by a slow regular expression in a trigger.  Fix or disable the trigger, then restart Nag.`
                + ( suspects.length > 0 ? `\n\nThese triggers have regular expressions that can be slow:\n${suspects.join( '\n' )}` : '' ),
        } );
    }
}










/**
 * Starts a new combat watcher window for the specified character.
 * 
 * @param {boolean} isDev The development environment flag.
 */
function startCombatWatcherWindow( isDev ) {
    
    if ( combatWatcher.window == null ) {

        combatWatcher.window = new BrowserWindow( {
            show: isDev === true,
            webPreferences: workerWebPreferences( 'combat-watcher', isDev ),
            // alwaysOnTop: true,
        } );
        combatWatcher.window.webContents.openDevTools( { mode: 'undocked' } );
        combatWatcher.window.loadURL( `file://${__dirname}/threads/combat-watcher.html` );

        combatWatcher.window.webContents.once( 'dom-ready', () => {
            cwReady = true;
            if ( cwOnDomReady ) {
                cwOnDomReady();
                cwOnDomReady = undefined;
            }
        } );

        combatWatcher.window.setPosition( 100, 500 );
    }
}










/**
 * Starts/changes the combat watcher to watch the specified character.
 * 
 * @param {CharacterModel} character The character to watch.
 * @param {number | undefined} logPosition The position the log watcher should start processing log entries.
 * @param {() => void} sendTick The send tick method.
 * @returns 
 */
function changeCombatCharacter( character, logPosition, sendTick ) {
    if ( !cwReady ) {
        cwOnDomReady = () => changeCombatCharacter( character, logPosition, sendTick );
        return;
    }

    combatWatcher.characterId = character.characterId;
    combatWatcher.character = character;

    combatWatcher.window.webContents.send( 'log:character:changed', { character: character, logPosition: logPosition } );
    sendTick();

    mainWinRef?.reference?.webContents.send( 'combat:character:changed', character.characterId );
}




















module.exports = LogBootstrapper;
