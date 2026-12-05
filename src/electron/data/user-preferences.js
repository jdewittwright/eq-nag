const { ipcMain, BrowserWindow, dialog, shell, app } = require( "electron" );
const Store = require( './store' );
const ForwardRef = require( '../forward-ref' );
const path = require( 'path' );
const fs = require( 'fs' );
const { SharedTriggerPermissions } = require( './models/sharing-service' );
const { FctStylesModel } = require( './models/fct' );
const { StyleProperties, LogMaintenanceRules, UserPreferencesStoreModel } = require( './models/common' );
const { logBackupSchedule } = require( '../utilities/log-schedule' );
const archiver = require( 'archiver' );
const FsUtilities = require( '../utilities/file-system' );
const LogBootstrapper = require( "../log-bootstrap" );
const { DeathRecapPreferences } = require( '../data/models/death-recap' );
const { GinaToNagOverlay } = require( "./models/trigger" );
const log = require( 'electron-log' );
const { DpsMeterSettings } = require( "./models/combat-parser" );
const { migrateUserPreferencesData } = require( "./migrations/user-preferences-database-migration" );
const { FileReadDelays } = require( "./models/core" );

const possibleEqFolders = [
    '\\users\\public\\Everquest',
    '\\Users\\Public\\Daybreak Game Company\\Installed Games\\Everquest',
    '\\Daybreak Game Company\\Installed Games\\Everquest',
    '\\Games\\Everquest',
    '\\Everquest',
    '\\Program Files\\Steam\\steamapps\\Everquest',
    '\\Program Files\\Steam\\steamapps\\Everquest Live',
    '\\Steam\\steamapps\\Everquest',
    '\\Steam\\steamapps\\Everquest Live',
    '\\steamapps\\Everquest',
    '\\steamapps\\Everquest Live',
];

/** @type {(() => void)[]} */
const prefChangeListeners = [];

/** How many log backups the history keeps. */
const logMaintenanceHistoryLimit = 50;

const defaultLogFileSizeMb = 100;
const defaultLogMaintenanceDelaySeconds = 20;
const defaultTriggerLogRetentionCount = 500;
/** @type {Record<string, Electron.WebContents[]>} */
const keySubscribers = {};

/**
 * The settings the windows can read and change by name with settings:get and
 * settings:set.  Anything else (methods, internal fields, other settings) is
 * refused, so a window can't replace parts of the preferences store.  Add a
 * key here when a window starts using it.
 *
 * Every key must have a getter and a setter on UserPreferencesStore.
 */
const genericSettingKeys = Object.freeze( [
    // SettingsKeys in src/app/core.model.ts.
    'logMaintenanceRules',
    'allowPrerelease',
    'voiceIndex',
    'enableCheckWindowPosition',
    'sharedTriggerPermissions',
    'speechVolume',
    'audioVolume',
    'baseSpeakingRate',
    'enableGpuAcceleration',
    'dpsWindowPosition',
    'dpsMeterSettings',
    'serverTrustedPlayers',
    'serverBlockedPlayers',
    // Used by name elsewhere.
    'askForCombatGroupMigrations',
    'defaultPaletteName',
    'fileReadDelays',
] );

/**
 * Returns true if windows can read and change the given setting by name.
 *
 * @param {unknown} key The setting key.
 * @returns {boolean}
 */
function isGenericSettingKey( key ) {
    return typeof key === 'string' && genericSettingKeys.includes( key );
}

/**
 * Sends the given window the setting's changes.  A window that subscribes
 * again (e.g. after it reloads) is only added once, so it isn't sent each
 * change more than once.
 *
 * @param {string} key The setting key.
 * @param {Electron.WebContents} subscriber The window's web contents.
 */
function subscribeToSetting( key, subscriber ) {
    const subscribers = keySubscribers[ key ] ?? ( keySubscribers[ key ] = [] );
    if ( !subscribers.includes( subscriber ) ) {
        subscribers.push( subscriber );
    }
}


/**
 * Get windows drives
 * */
function get_win_drives( success_cb, error_cb ) {
    var stdout = '';
    var spawn = require( 'child_process' ).spawn,
        list = spawn( 'cmd' );

    list.stdout.on( 'data', function ( data ) {
        stdout += data;
    } );

    list.stderr.on( 'data', function ( data ) {
        console.log( 'stderr: ' + data );
    } );

    list.on( 'exit', function ( code ) {
        if ( code == 0 ) {
            console.log( stdout );
            var data = stdout.split( '\r\n' );
            data = data.splice( 4, data.length - 7 );
            data = data.map( Function.prototype.call, String.prototype.trim );
            success_cb( data );
        } else {
            console.log( 'child process exited with code ' + code );
            error_cb();
        }
    } );
    list.stdin.write( 'wmic logicaldisk get caption\n' );
    list.stdin.end();
}

class UserPreferencesStore extends Store {

    /** The data store for this object.
     * @type {UserPreferencesStoreModel}
     */
    #data;

    /** @type {booleana} This will only be true when the user preferences database file is not found.  This is set by having the default for the user preferences. */
    get setup() {
        return this.#data.setup === true;
    }

    /** @type {boolean} If true, then Nag will enable GPU acceleration on load. */
    get enableGpuAcceleration() {
        return this.#data.enableGpuAcceleration === true ? true : false;
    }
    set enableGpuAcceleration( val ) {
        log.info( '[UserPreferences:enableGpuAcceleration]', val );
        this.#data.enableGpuAcceleration = val === true;
        this.storeDataFile( this.#data );
    }

    /** @type {boolean} If true, then GPU acceleration has been enabled and the main window has been loaded. */
    get disableGpuAcceleration() {
        // If it's not explicitly false, then return true.
        return this.#data.disableGpuAcceleration === false ? false : true;
    }
    set disableGpuAcceleration( val ) {
        log.info( '[UserPreferences:disableGpuAcceleration]', val );
        this.#data.disableGpuAcceleration = val === true;
        this.storeDataFile( this.#data );
    }

    /** @type {boolean} */
    get askForCombatGroupMigrations() {
        // If it's not explicitly false, then return true.
        return this.#data.askForCombatGroupMigrations === false ? false : true;
    }
    set askForCombatGroupMigrations( val ) {
        this.#data.askForCombatGroupMigrations = val === true;
        this.storeDataFile( this.#data );
    }

    /** @type {boolean} */
    get minimizeToTrayOnLoad() {
        return this.#data.minimizeToTrayOnLoad;
    }
    set minimizeToTrayOnLoad( val ) {
        this.#data.minimizeToTrayOnLoad = val;
        this.storeDataFile( this.#data );
    }

    /** @type {string} */
    get lastViewedUpdateNotes() {
        return this.#data.lastViewedUpdateNotes;
    }
    set lastViewedUpdateNotes( val ) {
        this.#data.lastViewedUpdateNotes = val;
        this.storeDataFile( this.#data );
    }

    /** @type {DeathRecapPreferences} */
    get deathRecap() {
        return this.#data.deathRecap;
    }
    set deathRecap( val ) {
        this.#data.deathRecap = val;
        this.storeDataFile( this.#data );
    }

    /** @type {string} */
    get detrimentalOverlayId() {
        return this.#data.detrimentalOverlayId;
    }
    set detrimentalOverlayId( val ) {
        this.#data.detrimentalOverlayId = val;
        this.storeDataFile( this.#data );
    }

    /** @type {string} */
    get beneficialOverlayId() {
        return this.#data.beneficialOverlayId;
    }
    set beneficialOverlayId( val ) {
        this.#data.beneficialOverlayId = val;
        this.storeDataFile( this.#data );
    }

    /** @type {string} */
    get alertOverlayId() {
        return this.#data.alertOverlayId;
    }
    set alertOverlayId( val ) {
        this.#data.alertOverlayId = val;
        this.storeDataFile( this.#data );
    }

    /** @type {boolean} */
    get setupCompleted() {
        return this.#data.setupCompleted;
    }
    set setupCompleted( val ) {
        this.#data.setupCompleted = val;
        this.storeDataFile( this.#data );
    }

    get windowHeight() {
        return this.#data.windowBounds.height;
    }
    set windowHeight( val ) {
        this.#data.windowBounds.height = val;
        this.storeDataFile( this.#data );
    }

    get windowWidth() {
        return this.#data.windowBounds.width;
    }
    set windowWidth( val ) {
        this.#data.windowBounds.width = val;
        this.storeDataFile( this.#data );
    }

    get windowX() {
        return this.#data.windowBounds.x;
    }
    set windowX( val ) {
        this.#data.windowBounds.x = val;
        this.storeDataFile( this.#data );
    }

    get windowY() {
        return this.#data.windowBounds.y;
    }
    set windowY( val ) {
        this.#data.windowBounds.y = val;
        this.storeDataFile( this.#data );
    }

    /**
     * Updates the position and size of the main window.  Dragging a window
     * calls this constantly, so the save waits until the window stops moving.
     *
     * @param {{x: number, y: number, width: number, height: number}} bounds The window bounds.
     */
    setWindowBounds( bounds ) {
        Object.assign( this.#data.windowBounds, bounds );
        this.scheduleStoreDataFile( this.#data );
    }

    get logFile() {
        return this.#data.logFile;
    }
    set logFile( val ) {
        this.#data.logFile = val;
        this.storeDataFile( this.#data );
    }

    get voiceIndex() {
        if ( this.#data && this.#data.voiceIndex > -1 ) {
            return this.#data.voiceIndex;
        } else {
            return 0;
        }
    }
    set voiceIndex( val ) {
        this.#data.voiceIndex = val;
        this.storeDataFile( this.#data );
    }

    get masterVolume() {
        if ( this.#data && this.#data.masterVolume > -1 ) {
            return this.#data.masterVolume;
        } else {
            return 100;
        }
    }
    set masterVolume( val ) {
        this.#data.masterVolume = val <= 100 && val >= 0 ? val : 100;
        this.storeDataFile( this.#data );
    }

    get speechVolume() {
        if ( this.#data && this.#data.speechVolume > -1 ) {
            return this.#data.speechVolume;
        } else {
            return 100;
        }
    }
    set speechVolume( val ) {
        this.#data.speechVolume = val <= 100 && val >= 0 ? val : 100;
        this.storeDataFile( this.#data );
    }

    get audioVolume() {
        if ( this.#data && this.#data.audioVolume > -1 ) {
            return this.#data.audioVolume;
        } else {
            return 100;
        }
    }
    set audioVolume( val ) {
        this.#data.audioVolume = val <= 100 && val >= 0 ? val : 100;
        this.storeDataFile( this.#data );
    }

    get baseSpeakingRate() {
        if ( this.#data && this.#data.baseSpeakingRate > 0 && this.#data.baseSpeakingRate <= 4 ) {
            return this.#data.baseSpeakingRate;
        } else {
            return 1;
        }
    }
    set baseSpeakingRate( val ) {
        this.#data.baseSpeakingRate = val <= 4 && val > 0 ? val : 1;
        this.storeDataFile( this.#data );
    }

    get enableFct() {
        return this.#data.enableFct === true;
    }
    set enableFct( val ) {
        this.#data.enableFct = val === true;
        this.storeDataFile( this.#data );
    }

    get fctShowCriticalsInline() {
        return this.#data.fctShowCriticalsInline === true;
    }
    set fctShowCriticalsInline( val ) {
        this.#data.fctShowCriticalsInline = val === true;
        this.storeDataFile( this.#data );
    }

    get damageDealtOverlayId() {
        return this.#data.damageDealtOverlayId;
    }
    set damageDealtOverlayId( val ) {
        this.#data.damageDealtOverlayId = val;
        this.storeDataFile( this.#data );
    }

    get damageReceivedOverlayId() {
        return this.#data.damageReceivedOverlayId;
    }
    set damageReceivedOverlayId( val ) {
        this.#data.damageReceivedOverlayId = val;
        this.storeDataFile( this.#data );
    }

    get fctStyles() {
        return this.#data.fctStyles;
    }
    set fctStyles( val ) {
        this.#data.fctStyles = val;
        this.storeDataFile( this.#data );
    }

    get hasExtendedDotFocus() {
        return this.#data.hasExtendedDotFocus;
    }
    set hasExtendedDotFocus( val ) {
        this.#data.hasExtendedDotFocus = val;
        // this.storeDataFile( this.#data );
    }

    get extendedDotFocusPercent() {
        return this.#data.extendedDotFocusPercent;
    }
    set extendedDotFocusPercent( val ) {
        this.#data.extendedDotFocusPercent = val;
        // this.storeDataFile( this.#data );
    }

    get extendedDotFocusDecayLevel() {
        return this.#data.extendedDotFocusDecayLevel;
    }
    set extendedDotFocusDecayLevel( val ) {
        this.#data.extendedDotFocusDecayLevel = val;
    }

    get everquestInstallFolder() {
        return this.#data.everquestInstallFolder;
    }
    set everquestInstallFolder( val ) {
        this.#data.everquestInstallFolder = val;
    }

    /** @type {Record<string, string>} */
    get phoneticTransforms() {
        return this.#data.phoneticTransforms;
    }
    set phoneticTransforms( val ) {
        this.#data.phoneticTransforms = val;
    }

    /** @type {string[]} */
    get ignoreGinaObjects() {
        return this.#data.ignoreGinaObjects;
    }
    set ignoreGinaObjects( val ) {
        this.#data.ignoreGinaObjects = val;
    }

    /** @type {Record<string, any>} */
    get persistentStorage() {
        return this.#data.persistentStorage;
    }
    set persistentStorage( val ) {
        this.#data.persistentStorage = val;
    }

    /** @type {import("electron").Rectangle} */
    get rendererBounds() {
        return this.#data.rendererBounds;
    }
    set rendererBounds( val ) {
        this.#data.rendererBounds = val;
        this.storeDataFile( this.#data );
    }

    /** @type {boolean} */
    get glowOnStartup() {
        return this.#data.glowOnStartup === true;
    }
    set glowOnStartup( val ) {
        this.#data.glowOnStartup = val === true;
        this.storeDataFile( this.#data );
    }

    /** @type {LogMaintenanceRules} The log maintenance rules. */
    get logMaintenanceRules() {
        return this.#data.logMaintenanceRules ? this.#data.logMaintenanceRules : new LogMaintenanceRules();
    }
    set logMaintenanceRules( val ) {
        const schedule = logBackupSchedule( val );
        if ( schedule != null && schedule !== logBackupSchedule( this.#data.logMaintenanceRules ) ) {
            // A new schedule starts from now, so times before it don't count as missed.
            this.#data.lastScheduledLogBackup = new Date().toISOString();
        }
        this.#data.logMaintenanceRules = val;
        this.storeDataFile( this.#data );
    }

    /** @type {import('./models/common').LogMaintenanceHistory[]} The latest log backups, oldest first. */
    get logMaintenanceHistory() {
        // Entries from before Nag kept the details have no start time. The data
        // migration removes them.
        return ( this.#data.logMaintenanceHistory ?? [] ).filter( entry => entry.startedAt != null );
    }

    /**
     * When the last scheduled log backup was due, or when the schedule was last
     * changed.
     *
     * @type {Date | null}
     */
    get lastScheduledLogBackup() {
        const last = this.#data.lastScheduledLogBackup;
        return last != null ? new Date( last ) : null;
    }
    set lastScheduledLogBackup( val ) {
        this.#data.lastScheduledLogBackup = val?.toISOString() ?? null;
        this.storeDataFile( this.#data );
    }

    /** @type {boolean} */
    get allowPrerelease() {
        return this.#data.allowPrerelease === true;
    }
    set allowPrerelease( val ) {
        this.#data.allowPrerelease = val === true;
        this.storeDataFile( this.#data );
    }

    /** @type {string} */
    get defaultPaletteName() {
        return this.#data.defaultPaletteName;
    }
    set defaultPaletteName( val ) {
        this.#data.defaultPaletteName = val;
        this.storeDataFile( this.#data );
    }

    /** @type {GinaToNagOverlay[]} */
    get ginaOverlayMapping() {
        return this.#data.ginaOverlayMapping;
    }
    set ginaOverlayMapping( val ) {
        this.#data.ginaOverlayMapping = val;
        this.storeDataFile( this.#data );
    }

    /** @type {string[]} */
    get hiddenModalIds() {
        return this.#data.hiddenModalIds ?? [];
    }
    set hiddenModalIds( val ) {
        this.#data.hiddenModalIds = val ?? [];
        this.storeDataFile( this.#data );
    }

    /** @type {number} */
    get logRetentionCount() {
        return this.#data.logRetentionCount ?? defaultTriggerLogRetentionCount;
    }
    set logRetentionCount( val ) {
        this.#data.logRetentionCount = val ?? defaultTriggerLogRetentionCount;
        this.storeDataFile( this.#data );
    }

    get enableCheckWindowPosition() {
        // Unless the user has explicitly disabled this feature, we'll enable it by default.
        return this.#data.enableCheckWindowPosition !== false;
    }
    set enableCheckWindowPosition( val ) {
        this.#data.enableCheckWindowPosition = val === true;
        this.storeDataFile( this.#data );
    }

    /** @type {SharedTriggerPermissions} */
    get sharedTriggerPermissions() {
        return this.#data.sharedTriggerPermissions ?? new SharedTriggerPermissions();
    }
    set sharedTriggerPermissions( val ) {
        this.#data.sharedTriggerPermissions = val;
        this.storeDataFile( this.#data );
    }

    /** @type {import('electron').Rectangle} */
    get dpsWindowPosition() {
        return this.#data.dpsWindowPosition;
    }
    set dpsWindowPosition( val ) {
        this.#data.dpsWindowPosition = val;
        this.storeDataFile( this.#data );
    }

    /** @type {number} */
    get dpsEncounterResetTimeMs() {
        return this.#data.dpsMeterSettings.encounterResetDelayMs ?? 30000;
    }
    set dpsEncounterResetTimeMs( val ) {
        this.#data.dpsMeterSettings.encounterResetDelayMs = val;
        this.storeDataFile( this.#data );
    }

    /** @type {DpsMeterSettings} */
    get dpsMeterSettings() {
        return this.#data.dpsMeterSettings;
    }
    set dpsMeterSettings( val ) {
        this.#data.dpsMeterSettings = val;
        this.storeDataFile( this.#data );
    }

    /** @type {FileReadDelays} */
    get fileReadDelays() {
        return this.#data.fileReadDelays ?? new FileReadDelays();
    }
    set fileReadDelays( val ) {
        this.#data.fileReadDelays = val ?? new FileReadDelays();
        this.storeDataFile( this.#data );
    }

    /** @type {Record<string, string[]>} */
    get serverTrustedPlayers() {
        return this.#data.serverTrustedPlayers ?? {};
    }
    set serverTrustedPlayers( val ) {
        this.#data.serverTrustedPlayers = val;

        if ( this.#data.serverTrustedPlayers ) {
            for ( let key in this.#data.serverTrustedPlayers ) {
                this.#data.serverTrustedPlayers[ key ] = this.#data.serverTrustedPlayers[ key ].filter( f => f != '' ) ?? [];
            }
        }

        this.storeDataFile( this.#data );
    }

    /** @type {Record<string, string[]>} */
    get serverBlockedPlayers() {
        return this.#data.serverBlockedPlayers ?? {};
    }
    set serverBlockedPlayers( val ) {
        this.#data.serverBlockedPlayers = val;

        if ( this.#data.serverBlockedPlayers ) {
            for ( let key in this.#data.serverBlockedPlayers ) {
                this.#data.serverBlockedPlayers[ key ] = this.#data.serverBlockedPlayers[ key ].filter( f => f != '' ) ?? [];
            }
        }

        this.storeDataFile( this.#data );
    }

    /** @type {(fctStyles: FctStylesModel) => void[]} */
    onFctStyleChanges = [];

    constructor() {
        super( {
            // We'll call our data file 'user-preferences'
            configName: 'user-preferences',
            defaults: { logFile: null, windowBounds: { width: undefined, height: undefined, x: undefined, y: undefined }, setup: true, version: 1 },
            virtual: [ 'setup' ]
        } );
        
        this.#data = this.parseDataFile();

        app.whenReady().then( () => {
            migrateUserPreferencesData( this.#data, this.configName, async ( data ) => {
                this.#data = data;
                await this.storeDataFileAsync( this.#data );
            } );
        } );
    }










    /**
     * Adds a log backup to the history, and drops the oldest if there are too many.
     *
     * @returns {boolean} False if it only repeats failures that are already in the history.
     *
     * @param {import('./models/common').LogMaintenanceHistory} entry The backup.
     * @param {object} [options]
     * @param {boolean} [options.isRetry] True if Nag keeps trying this backup while it fails.
     */
    addLogMaintenanceHistory( entry, { isRetry = false } = {} ) {

        const history = this.#data.logMaintenanceHistory ?? [];

        // A backup can be tried again every few minutes while it fails, for example
        // because a network drive is disconnected. That doesn't add an entry each
        // time, so it doesn't push everything else out of the history. Each log is
        // compared with its own latest entry, since logs can take turns failing.
        const latest = entry.logs.map( log => history.findLast( e => e.logs?.some( l => l.source === log.source ) ) );
        const repeats = isRetry && entry.logs.every( ( log, i ) => log.error != null && latest[ i ]?.logs.some( l => l.source === log.source && l.error === log.error ) );
        if ( repeats ) {
            latest.forEach( e => e.endedAt = entry.endedAt );
        } else {
            history.push( entry );
        }

        this.#data.logMaintenanceHistory = history.slice( -logMaintenanceHistoryLimit );
        this.storeDataFile( this.#data );
        return !repeats;
    }










    /**
     * Executes handler when specific changes have been made.
     * 
     * @param {() => void} fn Handler method executed after changes have been made.
     */
    onChanges( fn ) {
        prefChangeListeners.push( fn );
    }










    /**
     * Emits changes via the change listeners.
     */
    emitChanges() {
        prefChangeListeners.forEach( fn => fn() );
    }










    /**
     * Returns the x and y position of the overlay editor window.
     * 
     * @param {string} overlayId The id of the overlay.
     */
    getOverlayEditorPosition( overlayId ) {
        this.#data.overlayEditorPositions = this.#data.overlayEditorPositions != null ? this.#data.overlayEditorPositions : {};

        return this.#data.overlayEditorPositions[ overlayId ];
    }










    /**
     * Stores the x and y positions of the specified overlay window.
     * 
     * @param {string} overlayId The id of the overlay
     * @param {number} x The x position of the window.
     * @param {number} y The y position of the window.
     */
    setOverlayeEditorPosition( overlayId, x, y ) {
        this.#data.overlayEditorPositions = this.#data.overlayEditorPositions != null ? this.#data.overlayEditorPositions : {};
        this.#data.overlayEditorPositions[ overlayId ] = { x: x, y: y };
        this.storeDataFile( this.#data );
    }










    /**
     * Attaches store events to ipc main and dispatches react events to the main window.
     * 
     * @param {ForwardRef<BrowserWindow>} mainWindowRef The main window of the application.
     * @param {function} sendTick The send tick method.
     * @param {ForwardRef<LogBootstrapper>} logBootstrapRef The main window of the application.
     */
    attachIpcEvents( mainWindowRef, sendTick, logBootstrapRef ) {

        ipcMain.on( 'log:select', ( event, arg ) => {
            this.logFile = arg;
            event.sender.send( 'log:changed', arg );
        } );
        
        ipcMain.on( 'voice:select', ( event, arg ) => {
            this.voiceIndex = arg;
            sendTick();
        } );

        ipcMain.on( 'settings:set',
            /**
             * Updates the specified setting value.
             * 
             * @param {any} event The Event args.
             * @param {{key: string, value: any}} arg The setting data.
             */
            ( event, arg ) => {
                if ( !isGenericSettingKey( arg?.key ) ) {
                    log.warn( '[UserPreferences:settings:set] Refused an unknown setting:', arg?.key );
                    return;
                }
                this[ arg.key ] = arg.value;
                sendTick();
                this.emitChanges();
                if ( keySubscribers[ arg.key ]?.length > 0 ) {
                    for ( let i = keySubscribers[ arg.key ].length - 1; i >= 0; i-- ) {
                        const subscriber = keySubscribers[ arg.key ][ i ];
                        if ( subscriber && !subscriber.isDestroyed() ) {
                            subscriber.send( `settings:get:${arg.key}:generic`, this[ arg.key ] );
                        } else {
                            keySubscribers[ arg.key ].splice( i, 1 );
                        }
                    }
                }
            } );
        
        ipcMain.handle( 'settings:get',
            /**
             * 
             * @param {Electron.IpcMainEvent} event The Event args.
             * @param {{key: string, subscribe: boolean}} arg The setting data.
             */
            ( event, arg ) => {
                if ( !isGenericSettingKey( arg?.key ) ) {
                    log.warn( '[UserPreferences:settings:get] Refused an unknown setting:', arg?.key );
                    return undefined;
                }
                if ( arg.subscribe === true ) {
                    subscribeToSetting( arg.key, event.sender );
                }
                return this[ arg.key ];
            } );

        ipcMain.on( 'settings:get',
            /**
             * 
             * @param {Electron.IpcMainEvent} event The Event args.
             * @param {{key: string, subscribe: boolean}} arg The setting data.
             */
            ( event, arg ) => {
                if ( !isGenericSettingKey( arg?.key ) ) {
                    log.warn( '[UserPreferences:settings:get] Refused an unknown setting:', arg?.key );
                    return;
                }
                if ( arg.subscribe === true ) {
                    subscribeToSetting( arg.key, event.sender );
                }
                event.sender.send( `settings:get:${arg.key}:generic`, this[ arg.key ] );
            } );
        
        ipcMain.on( 'settings:set:masterVolume', ( event, arg ) => {
            this.masterVolume = arg;
            sendTick();
        } );
        
        ipcMain.on( 'settings:set:fct', ( event, arg ) => {
            this.enableFct = arg;
        } );

        ipcMain.on( 'settings:set:fctShowCriticalsInline', ( event, arg ) => {
            this.fctShowCriticalsInline = arg;
            this.emitChanges();
        } );
        
        ipcMain.on( 'settings:set:glowOnStartup', ( event, arg ) => {
            this.glowOnStartup = arg;
            sendTick();
        } );

        ipcMain.on( 'settings:get:glowOnStartup', ( event ) => {
            event.sender.send( 'settings:get:glowOnStartup', this.glowOnStartup );
        } );
        
        ipcMain.on( 'settings:set:focus-effects', ( event, arg ) => {
            
            this.hasExtendedDotFocus = arg.hasExtendedDotFocus;
            this.extendedDotFocusPercent = arg.extendedDotFocusPercent;
            this.extendedDotFocusDecayLevel = arg.extendedDotFocusDecayLevel;

            this.storeDataFile( this.#data );

        } );
        
        ipcMain.on( 'settings:set:damageDealtOverlayId', ( event, arg ) => {
            this.damageDealtOverlayId = arg;
        } );
        
        ipcMain.on( 'settings:set:damageReceivedOverlayId', ( event, arg ) => {
            this.damageReceivedOverlayId = arg;
        } );
        
        ipcMain.on( 'settings:set:fctStyles', ( event, arg ) => {
            this.fctStyles = arg;
            this.onFctStyleChanges?.forEach( fn => fn( this.fctStyles ) );
        } );

        ipcMain.on( 'settings:set:everquest-folder', ( event, folder ) => {
            this.everquestInstallFolder = folder;
            this.storeDataFile( this.#data );
        } );

        ipcMain.on( 'settings:get:everquest-folder', ( event, arg ) => {
            if ( this.#data.everquestInstallFolder != null && fs.existsSync( this.#data.everquestInstallFolder ) ) {
                event.sender.send( 'settings:get:everquest-folder', this.#data.everquestInstallFolder );
            } else {
                get_win_drives( drives => {
                    this.#data.everquestInstallFolder = null;

                    drives.forEach( drive => {
                        possibleEqFolders.forEach( eqFolder => {
                            if ( fs.existsSync( drive + eqFolder + '\\LaunchPad.exe' ) ) {
                                this.#data.everquestInstallFolder = drive + eqFolder;
                            }
                        } );
                    } );

                    this.storeDataFile( this.#data );
                    event.sender.send( 'settings:get:everquest-folder', this.#data.everquestInstallFolder );
                } );
            }
        } );

        ipcMain.on( 'settings:get:phonetic-transforms', ( event ) => {
            event.sender.send( 'settings:get:phonetic-transforms', this.#data.phoneticTransforms );
        } );

        ipcMain.on( 'settings:set:minimizeToTrayOnLoad', ( event, minimizeToTrayOnLoad ) => {
            this.minimizeToTrayOnLoad = minimizeToTrayOnLoad;
        } );

        ipcMain.on( 'settings:get:minimizeToTrayOnLoad', ( event ) => {
            event.sender.send( 'settings:get:minimizeToTrayOnLoad', this.minimizeToTrayOnLoad );
        } );

        ipcMain.on( 'settings:set:lastViewedUpdateNotes', ( event, lastViewedUpdateNotes ) => {
            this.lastViewedUpdateNotes = lastViewedUpdateNotes;
        } );

        ipcMain.on( 'settings:get:lastViewedUpdateNotes', ( event ) => {
            event.sender.send( 'settings:get:lastViewedUpdateNotes', this.lastViewedUpdateNotes );
        } );

        ipcMain.on( 'settings:set:deathRecap', ( event, deathRecap ) => {
            this.deathRecap = deathRecap;
        } );

        ipcMain.on( 'settings:get:deathRecap', ( event ) => {
            event.sender.send( 'settings:get:deathRecap', this.deathRecap );
        } );

        ipcMain.on( 'settings:set:detrimentalOverlayId', ( event, detrimentalOverlayId ) => {
            this.detrimentalOverlayId = detrimentalOverlayId;
        } );

        ipcMain.on( 'settings:get:detrimentalOverlayId', ( event ) => {
            event.sender.send( 'settings:get:detrimentalOverlayId', this.detrimentalOverlayId );
        } );

        ipcMain.on( 'settings:set:beneficialOverlayId', ( event, beneficialOverlayId ) => {
            this.beneficialOverlayId = beneficialOverlayId;
        } );

        ipcMain.on( 'settings:get:beneficialOverlayId', ( event ) => {
            event.sender.send( 'settings:get:beneficialOverlayId', this.beneficialOverlayId );
        } );

        ipcMain.on( 'settings:set:alertOverlayId', ( event, alertOverlayId ) => {
            this.alertOverlayId = alertOverlayId;
        } );

        ipcMain.on( 'settings:get:alertOverlayId', ( event ) => {
            event.sender.send( 'settings:get:alertOverlayId', this.alertOverlayId );
        } );

        ipcMain.on( 'settings:set:damageDealtOverlayId', ( event, damageDealtOverlayId ) => {
            this.damageDealtOverlayId = damageDealtOverlayId;
        } );

        ipcMain.on( 'settings:get:damageDealtOverlayId', ( event ) => {
            event.sender.send( 'settings:get:damageDealtOverlayId', this.damageDealtOverlayId );
        } );

        ipcMain.on( 'settings:get:damageReceivedOverlayId', ( event ) => {
            event.sender.send( 'settings:get:damageReceivedOverlayId', this.damageReceivedOverlayId );
        } );

        ipcMain.on( 'settings:get:fctStyles', ( event ) => {
            event.sender.send( 'settings:get:fctStyles', this.fctStyles );
        } );

        ipcMain.on( 'settings:set:setupCompleted', ( event, setupCompleted ) => {
            this.setupCompleted = setupCompleted;
        } );

        ipcMain.handle( 'settings:get:setupCompleted', ( event, arg ) => {
            return this.setupCompleted;
        } );

        ipcMain.on( 'settings:set:phonetic-transforms',
            /**
             * @param {Record<string, string>} transforms
             */
            ( event, transforms ) => {
                this.#data.phoneticTransforms = transforms;
                this.storeDataFile( this.#data );
                sendTick();
            } );

        ipcMain.on( 'settings:get:ignore-gina-objects', ( event ) => {
            event.sender.send( 'settings:get:ignore-gina-objects', this.#data.ignoreGinaObjects );
        } );

        ipcMain.on( 'settings:download-log', () => {
            let logPath = path.join( this.userDataPath, 'logs', 'main.log' );

            if ( fs.existsSync( logPath ) ) {
                let logZip = path.join( this.userDataPath, 'log.zip' );
                let output = fs.createWriteStream( logZip );
                let zip = archiver( 'zip' );
                
                output.on( 'close', () => {

                    let options = {
                        //Placeholder 1
                        title: "EQ Nag - Log File",
                
                        //Placeholder 2
                        defaultPath: "nag-log.zip",
                
                        //Placeholder 4
                        buttonLabel: "Save Log File",
                
                        //Placeholder 3
                        filters: [
                            { name: 'Zip', extensions: [ 'zip' ] }
                        ]
                    }

                    const WIN = BrowserWindow.getFocusedWindow();

                    dialog.showSaveDialog( WIN, options ).then( saveResult => {
                        if ( !saveResult.canceled ) {
                            fs.copyFile( logZip, saveResult.filePath, () => { } );
                        }
                    } );
                } );

                zip.pipe( output );
                zip.file( logPath, { name: 'main.log' } );
                zip.finalize();
            }

        } );

        ipcMain.on( 'settings:open-data-folder', () => {
            shell.openPath( this.userDataPath );
        } );

        ipcMain.on( 'settings:download-data-files', () => {
            let dataPath = path.join( this.userDataPath, 'migrations_backup' );

            if ( !fs.existsSync( dataPath ) ) {
                fs.mkdirSync( dataPath );
            }

            let filename = `${FsUtilities.getFileTimestamp( undefined, 'backup' )}_full-backup.zip`;
            let dataZip = path.join( this.userDataPath, filename );
            let output = fs.createWriteStream( dataZip );
            let zip = archiver( 'zip' );
                
            output.on( 'close', () => {

                let options = {
                    //Placeholder 1
                    title: "EQ Nag - Data Backup",
                
                    //Placeholder 2
                    defaultPath: filename,
                
                    //Placeholder 4
                    buttonLabel: "Save Backup File",
                
                    //Placeholder 3
                    filters: [
                        { name: 'Zip', extensions: [ 'zip' ] }
                    ]
                }

                const WIN = BrowserWindow.getFocusedWindow();

                dialog.showSaveDialog( WIN, options ).then( saveResult => {
                    if ( !saveResult.canceled ) {
                        fs.copyFile( dataZip, saveResult.filePath, () => { } );
                    }
                } );
            } );

            zip.pipe( output );
            let files = [ 'user-preferences.json', 'characters-database.json', 'files-database.json', 'overlays-database.json', 'trigger-database.json', 'players-database.json' ];
            files.forEach( file => {
                zip.file( path.join( this.userDataPath, file ), { name: file } );
            } );
            zip.finalize();
        } );

        ipcMain.on( 'settings:set:ignore-gina-objects',
            /**
             * @param {string[]} ignoredObjects
             */
            ( event, ignoredObjects ) => {
                this.#data.ignoreGinaObjects = ignoredObjects;
                this.storeDataFile( this.#data );
                sendTick();
            } );
        
        

        ipcMain.on( 'settings:get:persistent-storage', ( event ) => {
            event.sender.send( 'settings:get:persistent-storage', this.persistentStorage );
        } );

        ipcMain.on( 'settings:set:persistent-storage-value',
            /**
             * @param {{keys: string[], value: string}} storeValue
             */
            ( event, storeValue ) => {
                // These keys can come from a shared trigger or from text in the
                // log, and these names would change every object in the process.
                const unsafeKeys = [ '__proto__', 'constructor', 'prototype' ];
                if ( !Array.isArray( storeValue.keys ) || storeValue.keys.some( key => typeof key !== 'string' || unsafeKeys.includes( key ) ) ) {
                    log.warn( '[user-preferences] Ignored a stored variable with an invalid key.' );
                    return;
                }

                this.persistentStorage = this.persistentStorage ? this.persistentStorage : {};

                let storage = this.persistentStorage;
                let mi = storeValue.keys.length - 1;

                for ( let i = 0; i < storeValue.keys.length; i++ ) {
                    if ( i === mi ) {
                        storage[ storeValue.keys[ i ] ] = storeValue.value;
                    } else {
                        if ( storage[ storeValue.keys[ i ] ] == null || typeof storage[ storeValue.keys[ i ] ] !== 'object' ) {
                            storage[ storeValue.keys[ i ] ] = {};
                        }
                        storage = storage[ storeValue.keys[ i ] ];
                    }
                }
                
                this.storeDataFile( this.#data );
                logBootstrapRef.reference.sendToEach( 'settings:get:persistent-storage', this.persistentStorage );
            } );
        
        ipcMain.on( 'settings:get:hidden-modal-ids', ( event ) => {
            event.sender.send( 'settings:get:hidden-modal-ids', this.hiddenModalIds );
        } );

        ipcMain.on( 'settings:set:hidden-modal-ids', ( event, data ) => {
            this.hiddenModalIds = data;
            mainWindowRef.reference.webContents.send( 'settings:changed:hidden-modal-ids', this.hiddenModalIds );
        } );

        ipcMain.on( 'settings:set:hidden-modal-ids:add', ( event, modalId ) => {
            let data = this.hiddenModalIds;
            data.push( modalId );
            this.hiddenModalIds = data;
        } );

    }

}

module.exports = UserPreferencesStore;
