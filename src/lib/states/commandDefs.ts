/**
 * Zuordnung zwischen den vier steuerbaren Domaenen und dem Block der Antwort, aus dem
 * sich ihr Ist-Zustand ablesen laesst.
 *
 * Die Tabelle steht hier und nicht im StateWriter, weil zwei Bausteine sie brauchen:
 * Der Writer legt aus ihr die Befehls-States an, die CommandQueue baut aus ihr den
 * Endpunktpfad und entscheidet, ob Soll und Ist auseinanderliegen.
 *
 * **Befehls-States entstehen aus derselben Faehigkeitserkennung wie die Lese-States**
 * (E13/E15): Fehlt der Block in der Antwort, kann das Fahrzeug es nicht, und es wird
 * kein Schalter angelegt. Fuer den Enyaq heisst das vier nutzbare Befehle statt acht -
 * Standheizung und aktive Belueftung liefert er gar nicht erst.
 */
import { vehicleErrors } from '../api/client';
import { partFromErrorType } from '../api/parts';
import type { CommandDomain, VehiclePart, VehicleResponse } from '../api/types';
import type { ObjectNameKey } from '../i18n';

/** Was eine steuerbare Domaene ausmacht. */
export interface CommandDomainDef {
	/** Additional independently queued charging settings. */
	setting?: 'mode' | 'current' | 'profile';
	/** Profile identity for an atomic profile update. */
	profileId?: number;
	/** Numeric target setting, independently queued from start/stop. */
	numeric?: boolean;
	/** Domaene im Endpunktpfad, z.B. `air-conditioning`. */
	domain: CommandDomain;
	/** Block der Antwort und damit Kanal im Objektbaum, z.B. `airConditioning`. */
	part: VehiclePart;
	/** Pfad zum Zustandsfeld innerhalb des Blocks. */
	statePath: string;
	/**
	 * Werte, bei denen der Soll-Schalter `true` zeigt (E6).
	 *
	 * `COMPLETED` gehoert bewusst nicht dazu: Eine abgeschlossene Klimatisierung
	 * laeuft nicht mehr. `CONSERVING` und `READY_FOR_CHARGING` ebenso wenig - geladen
	 * wird nur bei `CHARGING`.
	 */
	activeStates: readonly string[];
	/** Known inactive values; missing and future values remain unknown. */
	inactiveStates?: readonly string[];
	/** Name des Soll-Schalters im Objektbaum. */
	label: ObjectNameKey;
	/** Deutscher Anzeigename des Soll-Schalters. */
	labelDe: string;
}

export const COMMAND_DEFS: readonly CommandDomainDef[] = [
	{
		domain: 'charging',
		part: 'charging',
		statePath: 'status.state',
		activeStates: ['CHARGING'],
		inactiveStates: [
			'CONNECT_CABLE',
			'CONSERVING',
			'READY_FOR_CHARGING',
			'DISCHARGING',
			'CHARGING_INTERRUPTED',
			'CHARGING_ERROR',
		],
		label: 'Charging on/off',
		labelDe: 'Laden ein/aus',
	},
	{
		domain: 'air-conditioning',
		part: 'airConditioning',
		statePath: 'state',
		activeStates: ['COOLING', 'HEATING', 'HEATING_AUXILIARY', 'VENTILATION'],
		inactiveStates: ['OFF', 'COMPLETED'],
		label: 'Air conditioning on/off',
		labelDe: 'Klimatisierung ein/aus',
	},
	{
		domain: 'auxiliary-heating',
		part: 'auxiliaryHeating',
		statePath: 'state',
		activeStates: ['PREHEATING', 'HEATING_AUXILIARY', 'VENTILATION'],
		inactiveStates: ['OFF'],
		label: 'Auxiliary heating on/off',
		labelDe: 'Standheizung ein/aus',
	},
	{
		domain: 'active-ventilation',
		part: 'activeVentilation',
		statePath: 'state',
		activeStates: ['PREHEATING', 'VENTILATION'],
		inactiveStates: ['OFF'],
		label: 'Active ventilation on/off',
		labelDe: 'Aktive Belüftung ein/aus',
	},
];

/**
 * Classifies only published on/off states, without guessing from unknown values.
 *
 * @param def Domain and its known vehicle states.
 * @param value Raw value from the response.
 * @returns Activity, or undefined when the vehicle supplied no known state.
 */
export function reportedActivity(def: CommandDomainDef, value: unknown): boolean | undefined {
	if (typeof value !== 'string') {
		return undefined;
	}
	if (def.activeStates.includes(value)) {
		return true;
	}
	return def.inactiveStates?.includes(value) ? false : undefined;
}

/**
 * Wie ein Befehl ausgegangen ist (E5).
 *
 * `FAILED` steht nicht in E5. Es ist trotzdem noetig: Ein `500`, ein `400` oder ein
 * Netzwerkfehler ist weder eine Ablehnung durch das Fahrzeug noch ein Verfall, und wer
 * so etwas als `EXPIRED` meldet, schickt jeden auswertenden Skript-Autor an die
 * falsche Stelle.
 */
export type CommandResult = 'SENT' | 'QUEUED' | 'COALESCED' | 'EXPIRED' | 'REJECTED_BY_VEHICLE' | 'FAILED';

/** Alle Ergebnisse mit ihrer Bedeutung - fuer `common.states` des Zustands. */
export const COMMAND_RESULTS: Readonly<Record<CommandResult, string>> = {
	SENT: 'Handed over to the API',
	QUEUED: 'Waiting for quota',
	COALESCED: 'Dropped, target state already reached',
	EXPIRED: 'Dropped, time to live exceeded',
	REJECTED_BY_VEHICLE: 'Rejected by the vehicle',
	FAILED: 'Failed, see log',
};

/** Was nach `<vin>.info.lastCommand.*` geschrieben wird. */
export interface CommandReport {
	/** Der Befehl, z.B. `charging.start`. */
	name: string;
	/** Wie er ausgegangen ist. */
	result: CommandResult;
	/** Zeitpunkt in Millisekunden seit Epoch. */
	timestamp: number;
	/** Problemtyp der API, sofern einer kam. */
	problemType?: string;
	/**
	 * Der ausloesende Zustand samt Wert, der quittiert werden soll.
	 *
	 * `ack: true` heisst hier **an die API uebergeben**, nicht "das Auto hat es getan" -
	 * mehr weiss der Adapter wegen `202` ohne Status-Endpunkt nicht (E6).
	 */
	acknowledge?: { path: string; value: boolean | number | string };
}

/**
 * Findet die Definition zu einem Antwortblock.
 *
 * @param part Der Block, z.B. `charging`.
 * @returns Die Definition, oder undefined wenn der Block nicht steuerbar ist.
 */
export function commandDefForPart(part: string): CommandDomainDef | undefined {
	return COMMAND_DEFS.find(def => def.part === part);
}

/** Charging limit uses the reported setting for deduplication and verification. */
export const CHARGING_LIMIT_DEF: CommandDomainDef = {
	domain: 'charging',
	part: 'charging',
	statePath: 'settings.targetStateOfChargeInPercent',
	activeStates: [],
	numeric: true,
	label: 'Charging limit',
	labelDe: 'Ladelimit',
};

export const CHARGING_LIMIT_PATH = 'charging.settings.targetStateOfChargeInPercent';

export const CHARGING_MODE_PATH = 'charging.settings.preferredChargeMode';
export const CHARGING_MODE_DEF: CommandDomainDef = {
	domain: 'charging',
	part: 'charging',
	statePath: 'settings.preferredChargeMode',
	activeStates: [],
	setting: 'mode',
	label: 'Charging on/off',
	labelDe: 'Laden ein/aus',
};

export const CHARGING_CURRENT_SETTINGS = [
	{ statePath: 'settings.maxChargeCurrentAc', field: 'chargingCurrent', values: ['REDUCED', 'MAXIMUM'] },
	{
		statePath: 'settings.maxChargeCurrentAcAmpere',
		field: 'maxChargingCurrentAmpere',
		values: [5, 10, 13, 32],
	},
] as const;

export const CHARGING_CURRENT_DEF: CommandDomainDef = {
	...CHARGING_MODE_DEF,
	statePath: CHARGING_CURRENT_SETTINGS[0].statePath,
	setting: 'current',
};

/**
 * Fields the vehicle currently advertises for the charging-current operation.
 *
 * @param response Latest vehicle data and its per-part errors.
 */
export function chargingCurrentParameters(response: VehicleResponse): ReadonlySet<string> {
	const operations = response.vehicle.operations;
	if (
		!Array.isArray(operations) ||
		vehicleErrors(response).some(error => partFromErrorType(error.type) === 'operations')
	) {
		return new Set();
	}
	const operation = operations.find(operation => operation?.name === 'setChargingCurrent');
	const parameters = operation?.vehicleDependentParameters;
	return operation?.requiresSpin !== true && Array.isArray(parameters)
		? new Set(parameters.flatMap(parameter => (typeof parameter?.name === 'string' ? [parameter.name] : [])))
		: new Set();
}

/**
 * Independent queue identity for each complete charging profile.
 *
 * @param id Profile ID.
 */
export function chargingProfileDef(id: number): CommandDomainDef {
	return {
		domain: 'charging-profiles',
		part: 'chargingProfiles',
		statePath: 'profiles',
		activeStates: [],
		setting: 'profile',
		profileId: id,
		label: 'Charging profile settings',
		labelDe: 'Einstellungen des Ladeprofils',
	};
}
