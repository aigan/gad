import { argumentsToArray, configSignature, mergeInto } from "./lib/utility.mjs";
import { objectlog } from "./lib/objectlog.mjs";
import { createCachingFunction } from "./lib/caching.mjs";
import { defaultDependencyInterfaceCreator } from "./lib/defaultDependencyInterface.mjs";
const defaultObjectlog = objectlog;


/***************************************************************
 *
 *  Default coonfiguration
 *
 ***************************************************************/


const defaultConfiguration = {
  requireRepeaterName: false,
  requireInvalidatorName: false,
  warnOnNestedRepeater: true,

  timeLevels: 4,

  // The two properties an observable answers itself instead of passing on
  // to its target: its metadata object (innerMeta(object) - see "Metadata")
  // and its timelines. Long names that no application data is likely to
  // use (until 4.0.0, "causality" and "timelines"); reach the metadata
  // object with innerMeta(object), whatever it is called.
  objectMetaProperty: "cascadeMetadataObject",
  objectTimelinesProperty: "cascadeTimelinesObject",

  useNonObservablesAsValues: false, 
  valueComparisonDepthLimit: 5, 

  sendEventsToObjects: true,
    // Reserved properties that you can override on observables IF sendEventsToObjects is set to true. 
    // onChange
    // onEstablish
    // onDispose
  onEventGlobal: null,
  emitReBuildEvents: false,

  // allowNonObservableReferences: true, // Allow observables to refer to non referables. TODO?
  
  onWriteGlobal: null, 
  onReadGlobal: null, 
  cannotReadPropertyValue: null,

  customObjectlog: null,
  customDependencyInterfaceCreator: null, //{recordDependencyOnArray, recordDependencyOnEnumeration, recordDependencyOnProperty, recordDependency, ...} - see lib/defaultDependencyInterface.js
  customCreateInvalidator: null, 
  customCreateRepeater: null,
}


function createWorld(configuration) {

  /***************************************************************
   *
   *  State
   *
   ***************************************************************/

  // Public state, shareable with other modules. 
  const state = {
    recordingPaused : 0,
    blockInvalidation : 0,
    postponeInvalidation : 0,
    postponeRefreshRepeaters: 0, 
  
    // Object creation
    nextObjectId: 1,
    nextTempObjectId: 1,
  
    // Stack
    context: null,

    // Observers
    observerId: 0,
    inActiveRecording: false,
    nextObserverToInvalidate: null,
    lastObserverToInvalidate: null,

    // Repeaters
    inRepeater: null,
    refreshingAllDirtyRepeaters: false,

    // The repeater work scheduler - see "Repeater scheduling: pipelines,
    // wavefronts, parking" below for the full design. One {active, parked}
    // pair of FIFOs per time level, holding *pipelines* (chainHeads), not
    // individual repeaters - a chainHead's own internal sortedQueue/parkedRepeaters
    // (see createChainHead()) is where the actual repeaters needing
    // attention live.
    workQueue: [...Array(configuration.timeLevels).keys()].map(() => ({
      active: { first: null, last: null },
      parked: { first: null, last: null },
    })),
    // How far the current wave has got - see "Repeater scheduling" below.
    workQueueTimeLock: -1,
    // The chainHead currently being drained by drainActivePipeline(), if
    // any - see scheduleWork()'s own use of it to detect "is new work
    // arriving for the very pipeline I'm mid-processing".
    activePipeline: null,

    // flush() (see below) - recursion-safe, like recordingPaused/
    // blockInvalidation above. While > 0, an invalidation/flagging that
    // would otherwise park (waiting for the next wave) instead retreats
    // the wave - see ensurePipelineActiveOrParked()/scheduleWork().
    flushing: 0,
    // Set by either kind of retreat (the outer workQueueTimeLock, or a
    // pipeline's own internal wavefront) - checked once, right after every
    // processRepeater() call, never mid-refresh - see checkWaveRetreat().
    waveRetreated: false,

    // Transaction ends - see "Transaction ends" below.
    runningRepeaters: 0,
    changedInTransaction: false,
    endingTransaction: false,
  };

  // Reserved key for each object handler's enumeration timeline (tracks
  // "who enumerated this object's keys", invalidated when a property is
  // defined or removed). A Symbol so it can never collide with a real
  // property name inside handler.timelines.
  const enumerationTimelineKey = Symbol("timelines.enumeration");

  // What an object's target holds in place of a value that has moved into
  // a timeline - see "Lazy timelines". It keeps the key's place among the
  // target's own keys, so the order an object's keys are enumerated in
  // doesn't depend on which of them happen to have been observed.
  const movedToTimeline = Symbol("movedToTimeline");


  /************************************************************************
   *
   *  Instance
   *
   ************************************************************************/

  const world = {
    name: configuration.name,
    sameAsPreviousDeep,
    
    // Main API
    observable,
    temporal,
    deeplyObservable,
    isObservable,
    isTemporal,
    invalidateOnChange,
    // ensure(): repeat(), by what it's for rather than how it works - the
    // name to use. "Ensure that the content is 200 narrower than the
    // layout": it's so now, stays so whatever changes, and is taken back
    // when the repeater is retracted. The same function - what it makes
    // is, as ever, a repeater.
    ensure: repeat,
    repeat,
    linkRepeater,
    finalize,
    establish,
    dispose,

    // Modifiers
    withoutRecording,
    withoutReactions: withoutReactionsDo,
    flush,
    accessInitialValues,
    declareState,
    declareGiven,
    retractRepeater,
    refreshIfNeeded,

    // Metadata
    meta,
    untrackedMeta,
    innerMeta,

    // Introspection
    hasObservers,
    sourcesOf,

    // Transaction
    transaction : postponeInvalidationsAndDo,
    postponeInvalidations,
    continueInvalidations,
    onTransactionEnd,

    // Debugging and testing
    
    // Logging (these log commands do automatic withoutRecording to avoid your logs destroying your test-setup) 
    log,
    loge : (string) => { usedObjectlog.loge(string) }, // "event"
    logs : () => { usedObjectlog.logs() }, // "separator"
    logss : () => { usedObjectlog.logss() },
    logGroup,
    logUngroup,
    logToString,
    
    // Advanced (only if you know what you are doing, typically used by plugins to cascade)
    state,
    enterContext,
    leaveContext,
    invalidateObserver,
    getOrCreateTimelineWriting,
    getOrCreateEnumerationTimelineWriting,
    invalidateDownstreamEnumerationObservers,
    seekTimelineWriting: seekWriting,
    assignArray,
    enumerationTimelineKey,
    proceedWithPostponedInvalidations, 

    // Libraries
    caching: createCachingFunction(observable, invalidateOnChange, withoutRecording, configuration.objectMetaProperty),
  };  


  /***************************************************************
   *
   *  Customize
   *
   ***************************************************************/

  // Custom observer creators
  const createRepeater = configuration.customCreateRepeater ? configuration.customCreateRepeater : defaultCreateRepeater;
  const createInvalidator = configuration.customCreateInvalidator ? configuration.customCreateInvalidator : defaultCreateInvalidator;

  // Dependency interface (plugin data structures connecting observer and observable)
  const dependencyInterface = configuration.customDependencyInterfaceCreator ? 
    configuration.customDependencyInterfaceCreator(world) 
    : 
    defaultDependencyInterfaceCreator(world);
  const recordDependencyOnArray = dependencyInterface.recordDependencyOnArray;
  const recordDependencyOnEnumeration = dependencyInterface.recordDependencyOnEnumeration;
  const recordDependencyOnProperty = dependencyInterface.recordDependencyOnProperty;
  // A custom interface without these records reads of prototype members
  // as any other (see "Prototype members").
  const recordDependencyOnPrototype = dependencyInterface.recordDependencyOnPrototype || null;
  const invalidatePrototypeObservers = dependencyInterface.invalidatePrototypeObservers || (() => {});
  const invalidateEnumerateObservers = dependencyInterface.invalidateEnumerateObservers;
  const invalidatePropertyObservers = dependencyInterface.invalidatePropertyObservers;
  const invalidateWritingObservers = dependencyInterface.invalidateWritingObservers;
  const collectOvertakenPropertyObservers = dependencyInterface.collectOvertakenPropertyObservers;
  const relocatePropertyObserverEntry = dependencyInterface.relocatePropertyObserverEntry;
  const removeAllSources = dependencyInterface.removeAllSources;

  // Object log
  const usedObjectlog = configuration.customObjectlog ? configuration.customObjectlog : defaultObjectlog;

  // Object.assign(world, require("./lib/causalityObject.js").bindToInstance(world));


  /***************************************************************
   *
   *  Constants
   *
   ***************************************************************/

  const staticArrayOverrides = createStaticArrayOverrides();



  /****************************************************
   *
   *          Deploy configuration
   *
   ****************************************************/

  const {
    requireRepeaterName,
    requireInvalidatorName,
    warnOnNestedRepeater,
    objectMetaProperty,
    objectTimelinesProperty,
    sendEventsToObjects,
    onEventGlobal,
    emitReBuildEvents,
    onWriteGlobal, 
    onReadGlobal, 
    cannotReadPropertyValue
  } = configuration;  

  // Let: a transaction end listener needs the events too (see
  // onTransactionEnd()), and turns them on.
  let emitEvents = !!onEventGlobal || sendEventsToObjects;

  /**********************************
   *
   *   State ajustments
   *
   **********************************/

  // Every one of these adjusts process-wide state for the duration of a
  // callback - and puts it back even if the callback throws (try/finally):
  // left wrong, it would silently corrupt everything that runs afterwards,
  // anywhere in the process, not just what threw.
  function withoutRecording(action) {
    state.recordingPaused++;
    updateContextState();
    try {
      return action();
    } finally {
      state.recordingPaused--;
      updateContextState();
    }
  }

  function postponeInvalidationsAndDo(callback) {
    state.postponeInvalidation++;
    try {
      return callback();
    } finally {
      state.postponeInvalidation--;
      // Even when the callback throws: what it did write before throwing
      // is written, and what depends on it must not stay stale.
      proceedWithPostponedInvalidations();
      settleTransaction();
    }
  }

  function postponeInvalidations() {
    state.postponeInvalidation++;
  }

  function continueInvalidations() {
    state.postponeInvalidation--;
    proceedWithPostponedInvalidations();
    settleTransaction();
  }


  /**********************************
   *
   *   Transaction ends
   *
   *   onTransactionEnd(listener) calls listener() each time a transaction
   *   that changed something has ended, and returns a function that
   *   removes it. For whoever gathers changes and acts on them as a whole
   *   - a store sending one message per transaction to a server, say -
   *   with the events (onEventGlobal, onChange) telling it what changed.
   *
   *   A transaction is one outermost transaction() (or postponeInvalidations()
   *   ... continueInvalidations()), together with everything it sets off:
   *   the repeaters it invalidates have run again when it ends. A write
   *   made outside any transaction and outside any repeater is a
   *   transaction of its own, and so is the first run of a repeater made
   *   outside any. A write a listener makes starts a new one, ended
   *   right after the listeners return.
   *
   **********************************/

  const transactionEndListeners = [];

  function onTransactionEnd(listener) {
    if (typeof(listener) !== "function") throw new Error("onTransactionEnd() expects a function.");
    transactionEndListeners.push(listener);
    emitEvents = true; // What marks a transaction as having changed something - see emitEvent().
    return () => {
      const index = transactionEndListeners.indexOf(listener);
      if (index !== -1) transactionEndListeners.splice(index, 1);
    };
  }

  // Nothing is going on that a transaction could end in the middle of.
  function atRest() {
    return state.postponeInvalidation === 0
      && state.postponeRefreshRepeaters === 0
      && !state.refreshingAllDirtyRepeaters
      && state.runningRepeaters === 0
      && state.context === null
      && !state.endingTransaction;
  }

  function settleTransaction() {
    if (!state.changedInTransaction || !atRest()) return;
    if (transactionEndListeners.length === 0) {
      state.changedInTransaction = false;
      return;
    }
    state.endingTransaction = true;
    try {
      let rounds = 0;
      while (state.changedInTransaction) {
        if (++rounds > 100) {
          state.changedInTransaction = false;
          throw new Error("onTransactionEnd(): the listeners changed something at the end of 100 transactions in a row - a listener that always writes?");
        }
        state.changedInTransaction = false;
        for (const listener of transactionEndListeners.slice()) listener();
      }
    } finally {
      state.endingTransaction = false;
    }
  }

  // A write handler made a transaction of its own when it is called at
  // rest - only while someone listens for transaction ends. (A write
  // without observers would otherwise never come by any place where a
  // transaction ends.)
  function inOwnTransaction(write) {
    return function() {
      if (transactionEndListeners.length === 0 || !atRest()) return write.apply(this, arguments);
      return postponeInvalidationsAndDo(() => write.apply(this, arguments));
    };
  }


  /**********************************
   *
   *   Metadata
   *
   *   What is known about an object, or about one of its properties,
   *   beyond its value - kept beside the object, so that the object keeps
   *   the shape it would have without it. Two kinds of record, each for
   *   the object as a whole or for one property, made the first time it is
   *   asked for and the same ever after:
   *
   *   meta(object, [property]) is an observable record: for what the user
   *   interface reads - the value last saved, whether it is being saved, an
   *   error, whether it is loaded.
   *
   *   untrackedMeta(object, [property]) is an untracked record: a plain
   *   object, never observed (not meta() read without tracking, but a
   *   record of its own). For bookkeeping that must not be observed - a
   *   component's untracked fields (this.untracked), the handle to
   *   disconnect an observer with.
   *
   *   Cascade decides no field of either. Put values, plain objects or
   *   observables in them; a layer that wants a corner of its own keeps one
   *   object under a name of its own.
   *
   *   innerMeta(object) is cascade's own bookkeeping about the object: its
   *   id, target, handler, proxy ... For reading (an id for a key, say);
   *   only cascade writes it.
   *
   **********************************/

  function innerMeta(object) {
    if (!isObservable(object)) throw new Error("innerMeta() expects an observable object.");
    return object[objectMetaProperty];
  }

  // Each record lives on the inner metadata object: the one for the object
  // under objectName, the ones for its properties in a map under mapName.
  function metaRecord(caller, object, property, hasProperty, objectName, mapName, create) {
    if (!isObservable(object)) throw new Error(caller + "() expects an observable object.");
    const objectMeta = object[objectMetaProperty];
    if (!hasProperty) {
      if (typeof(objectMeta[objectName]) === "undefined") objectMeta[objectName] = create();
      return objectMeta[objectName];
    }
    if (!objectMeta[mapName]) objectMeta[mapName] = new Map();
    let record = objectMeta[mapName].get(property);
    if (typeof(record) === "undefined") {
      record = create();
      objectMeta[mapName].set(property, record);
    }
    return record;
  }

  // Made at the baseline, whoever asks first: a record made from inside a
  // repeater must not be that repeater's, gone (or taken for a rebuilt
  // one) when it reruns.
  const createObservableRecord = () => accessInitialValues(() => observable({}));
  const createUntrackedRecord = () => ({});

  function meta(object, property) {
    return metaRecord("meta", object, property, arguments.length >= 2, "objectMetadata", "propertyMetadata", createObservableRecord);
  }

  function untrackedMeta(object, property) {
    return metaRecord("untrackedMeta", object, property, arguments.length >= 2, "untrackedObjectMetadata", "untrackedPropertyMetadata", createUntrackedRecord);
  }


  /**********************************
   *
   *   Introspection
   *
   *   hasObservers(object, [key]) tells whether anything observes `key` of
   *   the object right now - any repeater or invalidator, at any time
   *   position - or, without a key, anything of it at all: its
   *   properties, its keys, its elements, its prototype members. Not
   *   observed a moment ago is not final: a sole reader rerunning lets go
   *   of what it read and reads it again (onRemovedLastObserver fires in
   *   between), so ask once the reruns are done - after a flush, at the
   *   end of a transaction.
   *
   *   Where the observers are kept answers for more than the key:
   *   - a key found on the prototype (a method, a getter) is observed if
   *     any prototype member of the object is read - they are observed
   *     together (see "Prototype members");
   *   - an array's length and indices are observed if any of its elements
   *     are read - they are observed together, by what was read of the
   *     whole (see "Temporal arrays").
   *
   *   sourcesOf(observer) lists what a repeater (its own reads, not its
   *   children's) or an invalidator read in its last run, as
   *   { object, key, kind }, one entry each. kind is "property" (key is
   *   the property's name), "keys" (it enumerated the object), "elements"
   *   (it read an array's elements or length) or "prototype" (it read a
   *   method or getter on the prototype - key null: which one is not
   *   kept).
   *
   **********************************/

  // How a dependency interface names what an observer set is for - see
  // lib/defaultDependencyInterface.js.
  const sourceKinds = {
    propertyDependees: "property",
    enumerationDependees: "keys",
    arrayDependees: "elements",
    prototypeDependees: "prototype",
  };

  function requireIntrospection(caller) {
    if (typeof(dependencyInterface.isObserved) !== "function" || typeof(dependencyInterface.describeSource) !== "function") {
      throw new Error(caller + "() isn't supported by this world's customDependencyInterfaceCreator - it has no isObserved()/describeSource().");
    }
  }

  function timelineIsObserved(timeline) {
    if (typeof(timeline) === "undefined" || timeline === null) return false;
    for (let writing = timeline.first; writing !== null; writing = writing.next) {
      if (dependencyInterface.isObserved(writing.observers)) return true;
    }
    return false;
  }

  function hasObservers(object, key) {
    requireIntrospection("hasObservers");
    if (!isObservable(object)) throw new Error("hasObservers() expects an observable object.");
    const handler = object[objectMetaProperty].handler;
    const target = handler.target;
    const isObserved = dependencyInterface.isObserved;
    // A property's name, as the proxy is given it: list[3] reads "3".
    if (typeof(key) === "number") key = String(key);
    if (arguments.length < 2) {
      if (isObserved(handler.prototypeObservers)) return true;
      if (handler.elements && timelineIsObserved(handler.elements)) return true;
      const timelines = handler.timelines;
      if (timelineIsObserved(timelines[enumerationTimelineKey])) return true;
      for (const name in timelines) {
        if (timelineIsObserved(timelines[name])) return true;
      }
      return false;
    }
    if (handler.elements && (key === "length" || isArrayIndex(key))) {
      return timelineIsObserved(handler.elements);
    }
    if (timelineIsObserved(handler.timelines[key])) return true;
    return isPrototypeMember(handler, target, key) && isObserved(handler.prototypeObservers);
  }

  // A repeater's own partials, this run's and - between an invalidation
  // and the end of its rerun - the previous run's still awaiting it.
  function* partialsOf(repeater) {
    for (const list of [repeater.children, repeater.pendingChildren]) {
      if (!list) continue;
      for (let node = list.first; node !== null; node = node.nextSibling) {
        if (node.type === "partial") yield node;
      }
    }
  }

  function sourcesOf(observer) {
    requireIntrospection("sourcesOf");
    if (observer === null || typeof(observer) !== "object") {
      throw new Error("sourcesOf() expects a repeater or an invalidator.");
    }
    const observers = Array.isArray(observer.sources) ? [observer] : [...partialsOf(observer)];
    if (observers.length === 0 && !observer.children) {
      throw new Error("sourcesOf() expects a repeater or an invalidator.");
    }
    const found = new Map();
    const result = [];
    for (const each of observers) {
      for (const observerSet of each.sources) {
        const { handler, description, key, current } = dependencyInterface.describeSource(observerSet, each);
        if (!current) continue;
        const kind = sourceKinds[description] || description;
        const object = handler.proxy;
        const entryKey = kind === "property" ? key : null;
        let byKind = found.get(object);
        if (!byKind) found.set(object, byKind = new Set());
        const seen = kind + ":" + (typeof(entryKey) === "symbol" ? entryKey.toString() : String(entryKey));
        if (byKind.has(seen)) continue;
        byKind.add(seen);
        result.push({ object, key: entryKey, kind });
      }
    }
    return result;
  }

  function withoutReactionsDo(callback) {
    state.blockInvalidation++;
    try {
      callback();
    } finally {
      state.blockInvalidation--;
    }
  }

  // Give the application control over wave direction: while flushing > 0,
  // an invalidation/flagging that would normally park (waiting for the
  // next wave to come back around) instead moves the wave itself
  // backward, so it's picked up again within this same wave - see
  // ensurePipelineActiveOrParked()/scheduleWork()/checkWaveRetreat() under
  // "Repeater scheduling" below. Lets a modal dialog whose frame already
  // rendered add content back into it without waiting a frame, or a
  // view-model correct an invalid selection at the model level and have
  // everything downstream re-derive immediately - at the caller's own
  // risk of an infinite oscillation, same as any other loop whose
  // termination depends on the logic inside it eventually settling.
  function flush(callback) {
    state.flushing++;
    try {
      return callback();
    } finally {
      state.flushing--;
    }
  }

  // Read/write as though genuinely outside any repeater, regardless of
  // what's actually executing - currentTime()/currentReadTime()/
  // currentWriter() all derive purely from state.context, so nulling it
  // for the callback's duration reuses the exact same "write lands at the
  // baseline (time 0, writer null), read sees the latest" behavior
  // external code already gets for free (see currentTime()'s own
  // comment), rather than needing any new invalidation path. A write here
  // to a property that already has a baseline writing (any property a
  // repeater has read has one - see "Lazy timelines") reuses that
  // exact writing rather than splicing in a new one, so it goes through
  // the same unconditional, eager invalidateWritingObservers every
  // ordinary rewrite-in-place already gets - not migrateOvertakenObserversFor,
  // and so not subject to entryNeedsDeferredTreatment's same-chain
  // deferral either: this isn't overtaking a reader positioned after it,
  // it's rewriting the exact slot that reader already depends on.
  //
  // This only affects *where* a write lands, not *when* the resulting
  // invalidation is processed relative to the current wave - compose with
  // flush() (accessInitialValues(() => flush(() => ...)), either order)
  // when the correction also needs to settle within the same wave, rather
  // than waiting for the next one.
  function accessInitialValues(callback) {
    const savedContext = state.context;
    state.context = null;
    updateContextState();
    try {
      return callback();
    } finally {
      state.context = savedContext;
      updateContextState();
    }
  }

  // Declare some of an observable's properties as *state*, as opposed to
  // ordinary properties (see cascade.component/README.md, "Component state
  // and properties"): initialized exactly once, when the object is
  // established, and thereafter changed only from outside any repeater
  // (an event handler reacting to the user) or deliberately, at initial
  // time (accessInitialValues()) - never as a side effect of some repeater
  // in the pipeline recomputing. Two things follow, both enforced here:
  //
  //  1. setHandlerObject() throws on a write to a state property while a
  //     repeater is executing (state.inRepeater !== null). A write inside
  //     accessInitialValues() passes - that's the sanctioned way to write
  //     state from inside a pipeline, exactly what its name says.
  //  2. mergeInto() (lib/utility.js) skips state properties when a rebuild
  //     copies a freshly-constructed twin's properties onto the established
  //     object it was reconciled with (see finishRebuilding()) - so a
  //     rebuild can never reset state back to its defaults. This is the one
  //     place the distinction is gated: during a rebuild the constructed
  //     object is a throwaway anyway (setHandlerObject redirects its writes
  //     there via rebuildTwin), so a constructor is free to write defaults
  //     unconditionally without knowing whether it's a rebuild - it simply
  //     doesn't get copied back.
  //
  // The defaults are written at the baseline position (time 0, writer
  // null), same as an object literal's own construction data (see
  // "Lazy timelines") - deliberately *not* positioned within
  // whatever repeater happens to be constructing the object, so disposing
  // that repeater later can never unlink them.
  function declareState(object, defaults) {
    if (!isObservable(object)) throw new Error("declareState() expects an observable object.");
    const meta = object[objectMetaProperty];
    const register = (someMeta) => {
      if (!someMeta.stateProperties) someMeta.stateProperties = new Set();
      Object.keys(defaults).forEach((key) => someMeta.stateProperties.add(key));
    };
    register(meta);
    // While being rebuilt, writes to `object` land on its temporary twin
    // (see setHandlerObject's rebuildTwin redirect) - register there too, so
    // the write guard below treats both sides consistently.
    if (meta.rebuildTwin !== null) register(meta.rebuildTwin[objectMetaProperty]);
    accessInitialValues(() => {
      Object.keys(defaults).forEach((key) => { object[key] = defaults[key]; });
    });
    return object;
  }

  // Declare some of an observable's properties as *given*: written by
  // whoever creates it, and changed only by that creator giving them
  // again - a rebuild copying the new values over, inside a repeater.
  // Never assigned afterwards: a write to one from outside any repeater
  // (an event handler assigning it) calls onWrite(key) - the creator's
  // value comes back at its next rebuild, so such a write is almost
  // certainly a mistake. Only reported, not refused.
  function declareGiven(object, keys, onWrite) {
    if (!isObservable(object)) throw new Error("declareGiven() expects an observable object.");
    const meta = object[objectMetaProperty];
    meta.givenProperties = new Set(keys);
    meta.onGivenWrite = onWrite;
    return object;
  }


  /**********************************
   *
   *   Causality Global stacklets
   *
   **********************************/

  function updateContextState() {
    state.inActiveRecording = state.context !== null && state.context.isRecording && state.recordingPaused === 0;
    state.inRepeater = (state.context && state.context.type === "partial") ? state.context.repeater : null;
  }

  function enterContext(enteredContext) {
    enteredContext.parent = state.context;
    state.context = enteredContext;
    updateContextState();
    return enteredContext;
  }

  function leaveContext( activeContext ) {
    if( state.context && activeContext === state.context ) {
      state.context = state.context.parent;
    } else {
      throw new Error("Context missmatch");
    }
    updateContextState();
  }




  /***************************************************************
   *
   *  Non observables as value types
   *
   ***************************************************************/

  function sameAsPrevious(previousValue, newValue) {
    if (configuration.useNonObservablesAsValues) return sameAsPreviousDeep(previousValue, newValue, configuration.valueComparisonDepthLimit);
    if (previousValue === newValue || Number.isNaN(previousValue) && Number.isNaN(newValue)) return true;
    return sameFrozenValue(previousValue, newValue);
  }

  // Frozen plain data - arrays and plain objects, frozen (cascade.component's
  // frozen(), in setProperties()) - is a value: compared by content, not
  // identity, when both sides are frozen. Frozen, neither side can have
  // changed since, so the comparison holds. This is what makes a rebuilt
  // component's properties unchanged when they're equal: mergeInto()
  // writes each one back, reclaiming the previous run's writing, and
  // finalizeTouchedStaleWritings() compares the two with sameAsPrevious().
  // Inside a frozen value, whatever isn't frozen plain data (an
  // observable, a function, a class instance) is compared by identity. And
  // what isn't frozen at all is compared by identity as always - a large
  // structure's identity standing for the whole, rather than a
  // comparison node by node.
  function isFrozenPlainData(value) {
    if (value === null || typeof(value) !== "object" || !Object.isFrozen(value) || isObservable(value)) return false;
    if (Array.isArray(value)) return true;
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
  }

  function sameFrozenValue(previousValue, newValue, depth = 0) {
    if (previousValue === newValue || (Number.isNaN(previousValue) && Number.isNaN(newValue))) return true;
    if (!isFrozenPlainData(previousValue) || !isFrozenPlainData(newValue)) return false;
    if (depth > 64) return false; // Deeper than any property should be - treat as changed.
    if (Array.isArray(previousValue) !== Array.isArray(newValue)) return false;
    const previousKeys = Object.keys(previousValue);
    if (previousKeys.length !== Object.keys(newValue).length) return false;
    for (const key of previousKeys) {
      if (!Object.prototype.hasOwnProperty.call(newValue, key)) return false;
      if (!sameFrozenValue(previousValue[key], newValue[key], depth + 1)) return false;
    }
    return true;
  }

  function sameAsPreviousDeep(previousValue, newValue, valueComparisonDepthLimit) {
    if (typeof(valueComparisonDepthLimit) === "undefined") valueComparisonDepthLimit = 8;
    if (previousValue === null && newValue === null) return true;
    if ((previousValue === newValue || Number.isNaN(previousValue) && Number.isNaN(newValue))) return true;
    if (valueComparisonDepthLimit === 0) return false; // Cannot go further, cannot guarantee that they are the same.  
    if (typeof(previousValue) !== typeof(newValue)) return false; 
    if (typeof(previousValue) !== "object") return false;
    if ((previousValue === null) || (newValue === null)) return false; 
    if (isObservable(previousValue) || isObservable(newValue)) return false;
    if (Object.keys(previousValue).length !== Object.keys(newValue).length) return false; 
    for(let property in previousValue) {
      if (!sameAsPreviousDeep(previousValue[property], newValue[property], valueComparisonDepthLimit - 1)) {
        return false;
      }
    }
    return true;
  }


  /***************************************************************
   *
   *  Temporal arrays
   *
   *  An array's elements live on a timeline of their own - its
   *  *elements timeline* (handler.elements) - the same kind of timeline a
   *  property has, with writings positioned by (time, writer) and the
   *  same seeking, splicing, staleness and reuse across reruns (see
   *  "Timelines" below). What differs is what a writing holds:
   *
   *   - The baseline writing (time 0, writer null - construction, and
   *     every write from outside any repeater) holds the array's content
   *     outright (`ops === null`, `content`).
   *   - A repeater's writing holds the *operations* its partial performed
   *     (`ops`: push, pop, splice, an index set, ...), not a content of its
   *     own. Its content is whatever precedes it with the operations
   *     replayed on it. So a write is relative: a push from inside a
   *     repeater says "one more, after what's there", and when something
   *     before it changes, the push is simply replayed on that, without
   *     its writer running again.
   *
   *  The cursor. Contents aren't kept per writing - the timeline holds one
   *  *current content* (`cursorContent`), the elements as of one writing
   *  (`cursorWriting`), and moves it to wherever a read or write needs it
   *  (moveArrayCursor()): forward by replaying the operations in between,
   *  which is the common case - repeaters run one after another, in
   *  position order, and so does the wavefront checking readers - and
   *  otherwise by rebuilding from the baseline. A change at or before the
   *  cursor makes it rebuild next time (see arrayWritingLinked()/
   *  arrayWritingUnlinking()); a change after it doesn't touch it.
   *
   *  Readers. A read records, on the writing it resolved to, *what it
   *  read, and what it found there* (entry.arrayRead):
   *
   *   - whole:    iteration, ownKeys, and the reading methods (map, slice,
   *               indexOf, join, ...) - a copy of the elements.
   *   - length:   arr.length.
   *   - index i:  arr[i], at(i), shift() (index 0) - that element, and
   *               whether it's there.
   *   - from end: pop() (the last), at(-k) - the k:th element from the end.
   *
   *  The cursor moves on, so a reader can't keep a reference to what it
   *  saw - it keeps the values themselves. A whole read already costs as
   *  much as copying the elements; the others keep one value each.
   *
   *  A change to the elements - a write, a writing inserted, retracted, or
   *  replayed on a changed predecessor - flags every reader positioned
   *  after it (settleArrayChange()), and a flagged reader, once the
   *  wavefront reaches it, checks whether *its* read really changed
   *  (recheckArrayEntry()): a popper only cares whether the last element
   *  is still the same one, a reader of arr[2] only whether arr[2] is. A
   *  reader with no wavefront to wait for (an invalidator, a parallel
   *  pipeline's reader, or anyone, for a write from outside any repeater)
   *  is checked right away instead. Nothing is invalidated up front, so
   *  there's no need for the writing-level same-value bookkeeping
   *  properties have (staleWritingNeedsRetirement, nextValue) - the reader
   *  decides, by comparing what it found with what's there now.
   *
   *  Writes record reads of their own where they return what they found:
   *  pop() and shift() (the element removed), splice() (the elements
   *  removed - and the length, where the range depends on it). push() and
   *  unshift() return the new length, but don't record reading it: a
   *  pusher shouldn't rerun because something before it pushed too.
   *
   *  Other (non-index) properties of an array are ordinary properties, on
   *  ordinary property timelines (handler.timelines) - except function
   *  values (an onChange handler, say), which stay on the target, as for
   *  objects. The target itself is only a mirror of the latest elements
   *  (see syncArrayMirror()), kept for debuggers and console output, which
   *  look at a proxy's target directly.
   *
   ***************************************************************/

  // The elements timeline's key - what error messages and causality
  // strings name it as.
  const elementsTimelineKey = "(array elements)";

  // Arrays whose mirror (see syncArrayMirror()) may be behind their latest
  // content - synced by flushArrayMirrors(), at rest.
  const pendingArrayMirrors = new Set();

  // How far past the cursor a change is looked for, to tell whether it
  // leaves the cursor as it is (see arrayWritingIsAfterCursor()). Beyond
  // that it's taken to be before it - the cursor just rebuilds.
  const cursorLookahead = 8;

  function isArrayIndex(key) {
    if (typeof(key) !== "string") return false;
    const index = Number(key);
    return String(index >>> 0) === key && index !== 4294967295;
  }

  // What a reader found at one slot: whether there's an element there,
  // and which.
  function arraySlot(content, index) {
    const present = index >= 0 && index in content;
    return { present, value: present ? content[index] : undefined };
  }

  function sameArraySlot(slot, content, index) {
    const present = index >= 0 && index in content;
    if (slot.present !== present) return false;
    return !present || sameAsPrevious(slot.value, content[index]);
  }

  // What a reader read of the elements, and found: a copy of them all
  // (whole), the length, and slots by index - from the start, and from
  // the end.
  function createArrayRead() {
    return { whole: null, length: null, indices: null, fromEnd: null };
  }

  function addToArrayRead(read, kind, index, content) {
    if (kind === "whole") read.whole = content.slice();
    else if (kind === "length") read.length = content.length;
    else if (kind === "index") (read.indices || (read.indices = new Map())).set(index, arraySlot(content, index));
    else if (kind === "fromEnd") (read.fromEnd || (read.fromEnd = new Map())).set(index, arraySlot(content, content.length - index));
  }

  // `read`'s reads added to `into`'s, with what's found in `content` - which
  // both have been checked to agree with.
  function mergeArrayRead(into, read, content) {
    if (read.whole !== null) addToArrayRead(into, "whole", null, content);
    if (read.length !== null) addToArrayRead(into, "length", null, content);
    if (read.indices !== null) read.indices.forEach((slot, index) => addToArrayRead(into, "index", index, content));
    if (read.fromEnd !== null) read.fromEnd.forEach((slot, index) => addToArrayRead(into, "fromEnd", index, content));
  }

  // Whether what `read` found differs from what's in `content`.
  function arrayReadChanged(read, content) {
    if (read.whole !== null) {
      const whole = read.whole;
      if (whole.length !== content.length) return true;
      for (let i = 0; i < whole.length; i++) {
        if (!sameArraySlot(arraySlot(whole, i), content, i)) return true;
      }
      return false;
    }
    if (read.length !== null && read.length !== content.length) return true;
    if (read.indices !== null) {
      for (const [index, slot] of read.indices) {
        if (!sameArraySlot(slot, content, index)) return true;
      }
    }
    if (read.fromEnd !== null) {
      for (const [index, slot] of read.fromEnd) {
        if (!sameArraySlot(slot, content, content.length - index)) return true;
      }
    }
    return false;
  }

  // Perform one recorded operation on a plain array - for the first time,
  // or replayed (see moveArrayCursor()). Returns what the native method
  // returns.
  function applyArrayOp(array, op) {
    switch (op.kind) {
      case "push": return Array.prototype.push.apply(array, op.items);
      case "unshift": return Array.prototype.unshift.apply(array, op.items);
      case "pop": return array.pop();
      case "shift": return array.shift();
      case "splice": return Array.prototype.splice.apply(array, op.args);
      case "set": array[op.index] = op.value; return op.value;
      case "delete": return delete array[op.index];
      case "length": array.length = op.value; return op.value;
      case "assign":
        array.length = 0;
        for (let i = 0; i < op.items.length; i++) {
          if (i in op.items) array[i] = op.items[i];
        }
        array.length = op.items.length;
        return array;
      default: return Array.prototype[op.kind].apply(array, op.args); // reverse, sort, fill, copyWithin
    }
  }

  // Replays don't record: a sort's comparator replayed here is not the
  // reading of whoever happened to need the content.
  function replayArrayOps(content, writings) {
    state.recordingPaused++;
    updateContextState();
    try {
      writings.forEach((writing) => writing.ops.forEach((op) => applyArrayOp(content, op)));
    } finally {
      state.recordingPaused--;
      updateContextState();
    }
  }

  // The elements as of `writing` (after its own operations): the cursor,
  // moved there - forward, replaying the writings in between, if it's
  // ahead of the cursor; else rebuilt from the baseline. Returns the
  // cursor's content - live: read it right away, before anything moves
  // the cursor again (anything reading this array elsewhere, writing it,
  // or calling back into code that might); copy it to keep it.
  function moveArrayCursor(timeline, writing) {
    if (timeline.cursorWriting === writing) return timeline.cursorContent;
    if (timeline.cursorWriting !== null) {
      const path = [];
      let scan = timeline.cursorWriting.next;
      while (scan !== null && scan !== writing) {
        path.push(scan);
        scan = scan.next;
      }
      if (scan === writing) {
        path.push(writing);
        // Replayed onto the cursor's own content: a replay that throws (a
        // comparator, say) leaves it half moved - so the cursor goes, and
        // rebuilds next time, as below.
        const content = timeline.cursorContent;
        timeline.cursorWriting = null;
        timeline.cursorContent = null;
        replayArrayOps(content, path);
        timeline.cursorWriting = writing;
        timeline.cursorContent = content;
        return content;
      }
    }
    const baseline = timeline.first;
    const content = baseline.content.slice();
    const path = [];
    if (writing !== baseline) {
      let scan = baseline.next;
      while (scan !== null && scan !== writing) {
        path.push(scan);
        scan = scan.next;
      }
      if (scan === null) throw new Error("Array writing not on its timeline.");
      path.push(writing);
    }
    // Set before replaying, in case the replay throws (a comparator,
    // say): the cursor then rebuilds next time, rather than being left
    // half moved.
    timeline.cursorWriting = null;
    timeline.cursorContent = null;
    replayArrayOps(content, path);
    timeline.cursorWriting = writing;
    timeline.cursorContent = content;
    return content;
  }

  function invalidateArrayCursor(timeline) {
    timeline.cursorWriting = null;
    timeline.cursorContent = null;
  }

  // Whether `writing` (linked) is after the cursor - a change there leaves
  // the cursor's content as it is. Only looked for a little way past it
  // (see cursorLookahead) - the common case, a writer right after the last
  // one read: farther, it's taken to be before, which just costs a rebuild.
  function arrayWritingIsAfterCursor(timeline, writing) {
    if (timeline.cursorWriting === null) return true; // nothing to keep
    let scan = timeline.cursorWriting.next;
    for (let steps = 0; scan !== null && steps < cursorLookahead; steps++) {
      if (scan === writing) return true;
      scan = scan.next;
    }
    return false;
  }

  // A writing just spliced into the elements timeline - inserted, or
  // relinked somewhere (see spliceWritingIntoTimeline()).
  function arrayWritingLinked(timeline, writing) {
    timeline.version++;
    if (!arrayWritingIsAfterCursor(timeline, writing)) invalidateArrayCursor(timeline);
    pendingArrayMirrors.add(timeline.handler);
  }

  // A writing about to be unlinked from the elements timeline (see
  // unlinkWriting()) - still linked, so where it is can still be told.
  function arrayWritingUnlinking(timeline, writing) {
    timeline.version++;
    if (!arrayWritingIsAfterCursor(timeline, writing)) invalidateArrayCursor(timeline);
    pendingArrayMirrors.add(timeline.handler);
  }

  // The mirror (handler.target) follows the latest content - see
  // "Temporal arrays" above. Copied over only when it has fallen behind.
  function syncArrayMirror(handler) {
    const timeline = handler.elements;
    if (handler.mirrorVersion === timeline.version) return;
    const content = moveArrayCursor(timeline, timeline.last);
    const target = handler.target;
    target.length = 0;
    for (let i = 0; i < content.length; i++) {
      if (i in content) target[i] = content[i];
    }
    target.length = content.length;
    handler.mirrorVersion = timeline.version;
  }

  function flushArrayMirrors() {
    if (pendingArrayMirrors.size === 0) return;
    const handlers = [...pendingArrayMirrors];
    pendingArrayMirrors.clear();
    handlers.forEach(syncArrayMirror);
  }

  // Note on `entry` that it read (kind, index) and found it in `content` -
  // the elements as of the writing it's recorded on. Read before, and the
  // elements changed since (the timeline's version moved on): what it
  // found before is checked against what's there now first.
  function recordArrayRead(entry, timeline, kind, index, content) {
    if (!entry.arrayRead) {
      entry.arrayRead = createArrayRead();
    } else if (entry.arrayVersion !== timeline.version && arrayReadChanged(entry.arrayRead, content)) {
      invalidateObserver(entry.observer, timeline.handler.proxy, elementsTimelineKey);
    }
    entry.arrayVersion = timeline.version;
    addToArrayRead(entry.arrayRead, kind, index, content);
  }

  // Read the elements, as of the reader's own position, recording what
  // was read (see "Temporal arrays" above). Returns the cursor's content
  // for an index, the length or from the end - live, read it right away -
  // and a copy for a whole read, which may be iterated, or handed to
  // callbacks, while the cursor moves on.
  //
  // A partial reading its *own* writing - after its own push, say - sees
  // its own operations, but what that depends on is everything before
  // them: recorded as a whole read of the writing before its own (that
  // is where its operations replay from), so that a change there reaches
  // it, but its own later operations don't (they'd only make it rerun for
  // what it did itself).
  function observeArray(handler, kind, index) {
    const timeline = handler.elements;
    const time = readTimeOf(handler);
    const writer = writerOf(handler);
    const writing = seekWriting(timeline, time, writer);
    if (state.inActiveRecording) {
      let recordOn = writing;
      let recordKind = kind;
      if (writer !== null && writing.writer === writer && writing.previous !== null) {
        recordOn = writing.previous;
        recordKind = "whole";
      }
      const entry = recordDependencyOnArray(state.context, handler, recordOn, time, writer);
      recordOn.observersAllFlagged = false;
      recordArrayRead(entry, timeline, recordKind, index, moveArrayCursor(timeline, recordOn));
    }
    const content = moveArrayCursor(timeline, writing);
    return kind === "whole" ? content.slice() : content;
  }

  // The elements as a write at the current position finds them - which
  // is not what an external *read* sees (the latest), but the baseline.
  // Live - see moveArrayCursor().
  function contentAtWritePosition(handler) {
    return moveArrayCursor(handler.elements, seekWriting(handler.elements, writeTimeOf(handler), writerOf(handler)));
  }

  // The writing a write to the elements lands on: the current partial's
  // own (once it has written them this run), else its repeater's own from
  // its previous run, reclaimed (see repeater.dispose()/staleWritings -
  // as for properties, by timeline identity, in order), else whatever is
  // exactly at this position (the baseline, for a write from outside any
  // repeater), else a new one.
  function arrayWritingForWrite(handler) {
    const timeline = handler.elements;
    const context = writingContextOf(handler);
    let writing = context && context.writings ? context.writings.get(timeline) : undefined;
    if (typeof(writing) !== "undefined") return writing;

    const time = writeTimeOf(handler);
    const writer = writerOf(handler);
    const repeater = writer !== null ? writer.repeater : null;
    const staleQueue = repeater !== null && repeater.staleWritings !== null
      ? repeater.staleWritings.get(timeline)
      : undefined;
    if (staleQueue && staleQueue.length > 0) {
      writing = staleQueue.shift();
      if (staleQueue.length === 0) repeater.staleWritings.delete(timeline);
      writing.stale = false;
      writing.writer = writer;
      // This run's operations replace last run's - what changed, readers
      // decide (see settleTouchedArrayWritings()).
      writing.ops = [];
      relinkWriting(writing);
    } else {
      writing = findExactWriting(timeline, time, writer);
      if (writing === null) writing = insertNewWriting(timeline, time, writer);
    }
    if (context && context.writings) context.writings.set(timeline, writing);
    return writing;
  }

  // Perform `op` on the elements, at the current position. Readers
  // positioned after it are settled when the writing partial closes (see
  // settleTouchedArrayWritings(), from finalizeTouchedStaleWritings()) -
  // all its operations at once - or right away, for a write from outside
  // any repeater.
  function mutateArray(handler, op) {
    const writing = arrayWritingForWrite(handler);
    const timeline = handler.elements;
    const mirrorInSync = writing === timeline.last && handler.mirrorVersion === timeline.version;
    let result;
    if (writing.ops === null) {
      // The baseline holds its content outright. The cursor, if it's
      // there, follows it; anywhere else it's after it, and rebuilds.
      result = applyArrayOp(writing.content, op);
      if (timeline.cursorWriting === writing) applyArrayOp(timeline.cursorContent, op);
      else invalidateArrayCursor(timeline);
    } else {
      result = applyArrayOp(moveArrayCursor(timeline, writing), op);
      writing.ops.push(op);
    }
    timeline.version++;

    // The mirror: kept in step cheaply, by the same operation, when it was
    // in step - except for operations that would call back (a sort's
    // comparator) or that are cheaper to copy than to redo.
    if (mirrorInSync && (op.kind === "push" || op.kind === "pop" || op.kind === "set" || op.kind === "length")) {
      applyArrayOp(handler.target, op);
      handler.mirrorVersion = timeline.version;
    } else {
      pendingArrayMirrors.add(handler);
    }

    if (writing.writer !== null) {
      const partial = writing.writer;
      if (partial.touchedArrayWritings === null) partial.touchedArrayWritings = new Set();
      partial.touchedArrayWritings.add(writing);
    } else {
      settleArrayChange(writing, null);
      flushArrayMirrors();
    }
    return result;
  }

  // A recorded array read, positioned after a change, at `parkedOn` (the
  // writing it's recorded on): flag it to be checked when the wavefront
  // reaches it, or - with no wavefront between the change and it (see
  // entryNeedsDeferredTreatment()) - check it now.
  //
  // Returns whether the entry is left flagged (or gone) - nothing more to
  // do for it until it's checked.
  function settleArrayEntry(entry, parkedOn, referenceWriter) {
    if (entry.flagged || entry.removed || !entry.arrayRead) return true;
    if (entryNeedsDeferredTreatment(entry, referenceWriter)) {
      flagRepeaterEntry(entry.observer.repeater, entry, parkedOn);
      return true;
    }
    if (recheckArrayEntry(entry, parkedOn)) {
      invalidateObserver(entry.observer, parkedOn.timeline.handler.proxy, elementsTimelineKey);
    }
    return false;
  }

  // Settle every reader of `timeline` positioned after (time, writer):
  // those of `predecessor` (the writing at or before it) positioned after
  // it - overtaken - and every reader of `from` and every writing after
  // it, whose contents may all have changed. Collected first, settled
  // after: settling may move entries between writings.
  //
  // A writing whose readers are all flagged already is passed by (see
  // observersAllFlagged): within a wave, the readers after its wavefront
  // stay flagged until it reaches them, so the writers rerunning one after
  // another would otherwise visit every one of them again, each.
  function settleArrayReadersAfter(predecessor, time, writer, from, referenceWriter, extra) {
    if (state.blockInvalidation > 0) return;
    const settle = [];
    if (predecessor !== null) {
      collectOvertakenPropertyObservers(
        predecessor,
        (entryTime, entryWriter) => compareWritingToReader(time, writer, entryTime, entryWriter) < 0
      ).forEach((entry) => settle.push([entry, predecessor, null]));
    }
    const visited = [];
    for (let writing = from; writing !== null; writing = writing.next) {
      if (writing.observersAllFlagged === true) continue;
      const visit = { writing, allFlagged: true };
      visited.push(visit);
      // Being settled: anything that clears it meanwhile (an entry moved
      // here by a recheck, say) sets it false, and that stays.
      writing.observersAllFlagged = null;
      collectOvertakenPropertyObservers(writing, () => true).forEach((entry) => settle.push([entry, writing, visit]));
    }
    if (extra) {
      collectOvertakenPropertyObservers(extra, () => true).forEach((entry) => settle.push([entry, extra, null]));
    }
    state.postponeInvalidation++;
    try {
      settle.forEach(([entry, parkedOn, visit]) => {
        const leftFlagged = settleArrayEntry(entry, parkedOn, referenceWriter);
        if (visit !== null && !leftFlagged) visit.allFlagged = false;
      });
      // Before anything postponed runs - a rerun recording a read here
      // clears it again.
      visited.forEach((visit) => {
        if (visit.writing.observersAllFlagged === null) visit.writing.observersAllFlagged = visit.allFlagged;
      });
    } finally {
      state.postponeInvalidation--;
    }
    proceedWithPostponedInvalidations();
  }

  // `writing`'s content - and so every later one's - may have changed: it
  // was written, inserted, reclaimed, or moved.
  function settleArrayChange(writing, referenceWriter) {
    settleArrayReadersAfter(writing.previous, writing.time, writing.writer, writing, referenceWriter, null);
  }

  // Readers of what a partial wrote, settled once it closes - every
  // operation it performed, at once (see mutateArray()).
  function settleTouchedArrayWritings(partial) {
    if (partial.touchedArrayWritings === null) return;
    const writings = partial.touchedArrayWritings;
    partial.touchedArrayWritings = null;
    writings.forEach((writing) => {
      if (writing.linked) settleArrayChange(writing, writing.writer);
    });
  }

  // A repeater's writing from its previous run, never reclaimed (see
  // abandonStaleWriting()) - gone, and already unlinked since dispose():
  // its own readers, and every reader after where it was, see something
  // else now.
  function abandonStaleArrayWriting(writing) {
    writing.stale = false;
    const predecessor = seekWriting(writing.timeline, writing.time, writing.writer);
    settleArrayReadersAfter(predecessor, writing.time, writing.writer, predecessor.next, writing.writer, writing);
  }

  // Check a recorded array read against what it would read now, at its
  // own position: true if it changed. If not, the entry is moved to the
  // writing it resolves to now (if that's another one) - nothing it read
  // differs there.
  //
  // A reader positioned at its own writer's writing (it read, and then
  // wrote, in the same partial) resolves to the writing before it - what
  // was there when it read (see resolveFlaggedRepeater()'s same rule for
  // properties).
  function recheckArrayEntry(entry, parkedOn) {
    if (entry.removed) return false;
    const timeline = parkedOn.timeline;
    let fresh = seekWriting(timeline, entry.time, entry.writer);
    if (entry.writer !== null && fresh.writer === entry.writer && fresh.previous !== null) {
      fresh = fresh.previous;
    }
    const content = moveArrayCursor(timeline, fresh);
    if (arrayReadChanged(entry.arrayRead, content)) return true;
    entry.arrayVersion = timeline.version;
    if (fresh !== parkedOn) {
      const landed = relocatePropertyObserverEntry(parkedOn, fresh, entry);
      if (landed && landed !== entry) {
        fresh.observersAllFlagged = false;
        if (!landed.arrayRead) {
          landed.arrayRead = entry.arrayRead;
        } else {
          // The same reader already read `fresh` itself: one entry for
          // both reads - if what it found there is still there too.
          if (arrayReadChanged(landed.arrayRead, content)) return true;
          mergeArrayRead(landed.arrayRead, entry.arrayRead, content);
        }
        landed.arrayVersion = timeline.version;
      }
    }
    return false;
  }

  function createStaticArrayOverrides() {
    const result = Object.create(null);

    // Writes. `this` is the handler.
    result.push = function() {
      const items = argumentsToArray(arguments);
      const length = mutateArray(this, { kind: "push", items });
      if (emitEvents) emitSpliceEvent(this, length - items.length, null, items);
      return length;
    };

    result.unshift = function() {
      const items = argumentsToArray(arguments);
      const length = mutateArray(this, { kind: "unshift", items });
      if (emitEvents) emitSpliceEvent(this, 0, null, items);
      return length;
    };

    result.pop = function() {
      observeArray(this, "fromEnd", 1);
      const index = contentAtWritePosition(this).length - 1;
      const removed = mutateArray(this, { kind: "pop" });
      if (emitEvents && index >= 0) emitSpliceEvent(this, index, [removed], null);
      return removed;
    };

    result.shift = function() {
      observeArray(this, "index", 0);
      const length = contentAtWritePosition(this).length;
      const removed = mutateArray(this, { kind: "shift" });
      if (emitEvents && length > 0) emitSpliceEvent(this, 0, [removed], null);
      return removed;
    };

    result.splice = function() {
      const args = argumentsToArray(arguments);
      // What it removes - and returns - is read: those elements, and the
      // length too, wherever the range is relative to it.
      const length = contentAtWritePosition(this).length;
      const relative = (value) => {
        value = Math.trunc(Number(value)) || 0;
        return value < 0 ? Math.max(length + value, 0) : Math.min(value, length);
      };
      let start = 0;
      let count = 0;
      let readsLength = false;
      if (args.length > 0) {
        const rawStart = Math.trunc(Number(args[0])) || 0;
        start = relative(rawStart);
        if (rawStart < 0 || rawStart > length) readsLength = true;
        if (args.length === 1) {
          count = length - start;
          readsLength = true;
        } else {
          const rawCount = Math.trunc(Number(args[1])) || 0;
          count = Math.min(Math.max(rawCount, 0), length - start);
          if (rawCount > length - start) readsLength = true;
        }
      }
      if (readsLength) observeArray(this, "length");
      for (let i = start; i < start + count; i++) observeArray(this, "index", i);
      const removed = mutateArray(this, { kind: "splice", args });
      if (emitEvents) emitSpliceEvent(this, start, removed, args.slice(2));
      return removed;
    };

    ['reverse', 'sort', 'fill', 'copyWithin'].forEach((functionName) => {
      result[functionName] = function() {
        const args = argumentsToArray(arguments);
        const before = emitEvents ? contentAtWritePosition(this).slice() : null;
        mutateArray(this, { kind: functionName, args });
        if (emitEvents) emitSpliceEvent(this, 0, before, contentAtWritePosition(this).slice());
        return this.proxy;
      };
    });

    // Each a transaction of its own when called at rest - see inOwnTransaction().
    ['push', 'unshift', 'pop', 'shift', 'splice', 'reverse', 'sort', 'fill', 'copyWithin'].forEach((functionName) => {
      result[functionName] = inOwnTransaction(result[functionName]);
    });

    // Reads of the whole: run on the snapshot, recorded once. A callback
    // is handed the array itself (the proxy) as its third argument, as
    // natively - never the snapshot.
    ['indexOf', 'lastIndexOf', 'includes', 'join', 'slice', 'concat', 'flat', 'entries', 'keys', 'values',
      'toString', 'toLocaleString', 'toReversed', 'toSorted', 'toSpliced', 'with'].forEach((functionName) => {
      if (typeof(Array.prototype[functionName]) !== "function") return;
      result[functionName] = function() {
        const content = observeArray(this, "whole");
        return Array.prototype[functionName].apply(content, arguments);
      };
    });

    ['forEach', 'map', 'filter', 'some', 'every', 'find', 'findIndex', 'findLast', 'findLastIndex', 'flatMap'].forEach((functionName) => {
      if (typeof(Array.prototype[functionName]) !== "function") return;
      result[functionName] = function(callback, thisArgument) {
        const content = observeArray(this, "whole");
        if (typeof(callback) !== "function") return Array.prototype[functionName].apply(content, arguments);
        const proxy = this.proxy;
        return Array.prototype[functionName].call(content, (value, index) => callback.call(thisArgument, value, index, proxy));
      };
    });

    ['reduce', 'reduceRight'].forEach((functionName) => {
      result[functionName] = function(callback) {
        const content = observeArray(this, "whole");
        if (typeof(callback) !== "function") return Array.prototype[functionName].apply(content, arguments);
        const proxy = this.proxy;
        const reducer = (accumulator, value, index) => callback(accumulator, value, index, proxy);
        return arguments.length > 1
          ? Array.prototype[functionName].call(content, reducer, arguments[1])
          : Array.prototype[functionName].call(content, reducer);
      };
    });

    // One element - from the start, or (negative) from the end.
    result.at = function(index) {
      index = Math.trunc(Number(index)) || 0;
      if (index >= 0) return observeArray(this, "index", index)[index];
      const content = observeArray(this, "fromEnd", -index);
      return content[content.length + index];
    };

    return result;
  }


  /***************************************************************
   *
   *  Array Handlers
   *
   *  Indices and length are the elements (see "Temporal arrays" above);
   *  any other string key is an ordinary property of the array, on a
   *  property timeline of its own - the object handlers' own code, reused.
   *
   ***************************************************************/

  function getHandlerArray(target, key) {
    if (key === objectMetaProperty) {
      return this.meta;
    } else if (this.meta.rebuildTwin !== null) {
      let twinHandler = this.meta.rebuildTwin[objectMetaProperty].handler;
      return twinHandler.get.apply(twinHandler, [twinHandler.target, key]);
    }

    if (onReadGlobal && !onReadGlobal(this, target, key)) {
      return cannotReadPropertyValue;
    }

    if (typeof(key) === "symbol") {
      if (key === Symbol.iterator) return staticArrayOverrides.values.bind(this);
      return target[key];
    }
    if (key === "length") return observeArray(this, "length").length;
    if (isArrayIndex(key)) {
      const index = Number(key);
      return observeArray(this, "index", index)[index];
    }
    if (staticArrayOverrides[key]) return staticArrayOverrides[key].bind(this);
    if (key in Array.prototype || Object.prototype.hasOwnProperty.call(target, key)) return target[key];

    const time = readTimeOf(this);
    const writer = writerOf(this);
    if (state.inActiveRecording) recordDependencyOnProperty(state.context, this, key, time, writer);
    return readTimelineValue(this, key, time, writer);
  }

  function setHandlerArray(target, key, value) {
    if (key === objectMetaProperty) throw new Error("Cannot set the dedicated meta property '" + objectMetaProperty + "'");

    if (this.meta.rebuildTwin !== null) {
      let twinHandler = this.meta.rebuildTwin[objectMetaProperty].handler;
      return twinHandler.set.apply(twinHandler, [twinHandler.target, key, value]);
    }

    if (onWriteGlobal && !onWriteGlobal(this, target, key)) {
      return;
    }

    if (key === "length") {
      const length = Number(value);
      if (length >>> 0 !== length) throw new RangeError("Invalid array length");
      // Already so, at the baseline: nothing to write. (From inside a
      // repeater, a write is always written - it's relative to whatever
      // comes before it, which may yet change.)
      const visible = contentAtWritePosition(this);
      if (writerOf(this) === null && visible.length === length) return true;
      const previousLength = visible.length;
      mutateArray(this, { kind: "length", value: length });
      emitSetEvent(this, key, length, previousLength);
      return true;
    }

    if (isArrayIndex(key)) {
      const index = Number(key);
      const visible = contentAtWritePosition(this);
      const previousValue = visible[index];
      if (writerOf(this) === null && index in visible && sameAsPrevious(previousValue, value)) return true;
      mutateArray(this, { kind: "set", index, value });
      emitSpliceReplaceEvent(this, index, value, previousValue);
      return true;
    }

    // A function value (an onChange handler, say) and a symbol key stay
    // on the target, as for objects.
    if (typeof(key) === "symbol" || typeof(value) === "function") {
      target[key] = value;
      return true;
    }

    if (this.meta.stateProperties && this.meta.stateProperties.has(key) && state.inRepeater !== null) {
      throw new Error("Cannot write state property '" + key + "' from inside a repeater.");
    }
    return writeProperty(this, key, value, true);
  }

  function deletePropertyHandlerArray(target, key) {
    if (this.meta.rebuildTwin !== null) {
      let twinHandler = this.meta.rebuildTwin[objectMetaProperty].handler;
      return twinHandler.deleteProperty.apply(
        twinHandler, [twinHandler.target, key]);
    }

    if (onWriteGlobal && !onWriteGlobal(this, target, key)) {
      return;
    }

    if (key === "length") return false;
    if (isArrayIndex(key)) {
      const index = Number(key);
      const visible = contentAtWritePosition(this);
      if (writerOf(this) === null && !(index in visible)) return true;
      const previousValue = visible[index];
      mutateArray(this, { kind: "delete", index });
      emitDeleteEvent(this, key, previousValue);
      return true;
    }
    return deletePropertyHandlerObject.call(this, target, key);
  }

  function ownKeysHandlerArray(target) {
    if (this.meta.rebuildTwin !== null) {
      let twinHandler = this.meta.rebuildTwin[objectMetaProperty].handler;
      return twinHandler.ownKeys.apply(
        twinHandler, [twinHandler.target]);
    }

    if (onReadGlobal && !onReadGlobal(this, target)) {
      return cannotReadPropertyValue;
    }

    const content = observeArray(this, "whole");
    const time = readTimeOf(this);
    const writer = writerOf(this);
    if (state.inActiveRecording) recordDependencyOnEnumeration(state.context, this, time, writer);
    const keys = Object.keys(content);
    keys.push("length");
    Reflect.ownKeys(target).forEach((key) => {
      if (key !== "length" && !isArrayIndex(key)) keys.push(key);
    });
    timelineDataKeys(this, time, writer).forEach((key) => {
      if (keys.indexOf(key) === -1) keys.push(key);
    });
    return keys;
  }

  function hasHandlerArray(target, key) {
    if (this.meta.rebuildTwin !== null) {
      let twinHandler = this.meta.rebuildTwin[objectMetaProperty].handler;
      return twinHandler.has.apply(twinHandler, [twinHandler.target, key]);
    }

    if (onReadGlobal && !onReadGlobal(this, target, key)) {
      return cannotReadPropertyValue;
    }

    if (key === "length") return true;
    if (isArrayIndex(key)) {
      const index = Number(key);
      return index in observeArray(this, "index", index);
    }
    if (typeof(key) === "symbol" || key in Array.prototype) return key in target;
    return hasHandlerObject.call(this, target, key);
  }

  function definePropertyHandlerArray(target, key, descriptor) {
    if (this.meta.rebuildTwin !== null) {
      let twinHandler = this.meta.rebuildTwin[objectMetaProperty].handler;
      return twinHandler.defineProperty.apply(
        twinHandler, [twinHandler.target, key, descriptor]);
    }

    if (onWriteGlobal && !onWriteGlobal(this, target, key)) {
      return;
    }

    if (key === "length" || isArrayIndex(key)) {
      // An element is a value - no accessors, no flags of its own.
      if (!("value" in descriptor)) return false;
      return setHandlerArray.call(this, target, key, descriptor.value);
    }
    return definePropertyHandlerObject.call(this, target, key, descriptor);
  }

  function getOwnPropertyDescriptorHandlerArray(target, key) {
    if (this.meta.rebuildTwin !== null) {
      let twinHandler = this.meta.rebuildTwin[objectMetaProperty].handler;
      return twinHandler.getOwnPropertyDescriptor.apply(
        twinHandler, [twinHandler.target, key]);
    }

    if (onReadGlobal && !onReadGlobal(this, target, key)) {
      return cannotReadPropertyValue;
    }

    if (key === "length") {
      // Non-configurable, as on the target - a proxy must say so.
      return { value: observeArray(this, "length").length, writable: true, enumerable: false, configurable: false };
    }
    if (isArrayIndex(key)) {
      const index = Number(key);
      const content = observeArray(this, "index", index);
      if (!(index in content)) return undefined;
      return { value: content[index], writable: true, enumerable: true, configurable: true };
    }
    return getOwnPropertyDescriptorHandlerObject.call(this, target, key);
  }

  // Elements written as though from outside any repeater, all at once -
  // what a rebuild merges into an established array (see mergeInto()),
  // and anything else that replaces an array's content wholesale. An
  // absolute write: replayed, it ignores whatever came before it.
  function assignArray(proxy, items) {
    const handler = proxy[objectMetaProperty].handler;
    const before = emitEvents ? contentAtWritePosition(handler).slice() : null;
    mutateArray(handler, { kind: "assign", items: items.slice() });
    if (emitEvents) emitSpliceEvent(handler, 0, before, items.slice());
  }

  // Elements as one array's construction gives them: a baseline holding
  // the target's items, and the target left as the mirror of them.
  function createElementsTimeline(handler, target) {
    const timeline = {
      key: elementsTimelineKey,
      handler: handler,
      isArray: true,
      first: null,
      last: null,
      currentWriting: null,
      // The current content, and the writing it's the elements as of -
      // see moveArrayCursor(). None yet: built when first needed.
      cursorWriting: null,
      cursorContent: null,
      // Bumped by every change to the elements, anywhere on the timeline -
      // see recordArrayRead() and syncArrayMirror().
      version: 0,
    };
    reanchorEmptyTimeline(timeline);
    timeline.first.content = target.slice();
    handler.mirrorVersion = timeline.version;
    return timeline;
  }

  // An array's other own properties (not indices or its length) - moved
  // right away, unlike an object's (see "Lazy timelines").
  function moveArrayPropertiesIntoTimelines(handler, target) {
    Object.keys(target).forEach(function(key) {
      if (isArrayIndex(key)) return;
      const descriptor = Object.getOwnPropertyDescriptor(target, key);
      if (typeof(descriptor.get) === 'function' || typeof(descriptor.set) === 'function') return;
      if (typeof(descriptor.value) === 'function') return;
      delete target[key];
      const writing = getOrCreateTimelineWriting(handler, key, 0, null);
      writing.value = descriptor.value;
      writing.set = true;
    });
  }

  // finishRebuilding()'s reference translation, for an array: patch the
  // elements as seen here, silently - the baseline's content, or this
  // repeater's own writing (made absolute).
  function translateArrayElementsSilently(handler, translate) {
    const timeline = handler.elements;
    const writing = seekWriting(timeline, writeTimeOf(handler), writerOf(handler));
    const content = moveArrayCursor(timeline, writing);
    let changed = false;
    const translated = content.slice();
    for (let i = 0; i < translated.length; i++) {
      if (!(i in translated)) continue;
      const value = translate(translated[i]);
      if (value !== translated[i]) {
        translated[i] = value;
        changed = true;
      }
    }
    if (!changed) return;
    if (writing.ops !== null) writing.ops = [{ kind: "assign", items: translated.slice() }];
    else writing.content = translated.slice();
    // The cursor is at `writing` - and its content is now this.
    timeline.cursorContent = translated;
    timeline.version++;
    pendingArrayMirrors.add(handler);
  }


  /***************************************************************
   *
   *  Timelines
   *
   *  Storage for plain object properties is virtualized: instead of
   *  living directly on `target`, each property's value lives in a
   *  "writing" node on a per-property timeline - a linked list of
   *  writings ordered by time. A repeater/invalidator reads and writes
   *  at its own declared `time` (0 by default); reading resolves to the
   *  writing with the largest `time <= requested`.
   *
   *  A writing represents either a set (`set: true`, carrying a value,
   *  which may itself be `undefined`) or an unset (`set: false`) - i.e.
   *  "no value" is a distinct writing kind, not just an absent/missing
   *  value, so that an explicit `obj.a = undefined` can be told apart
   *  from `obj.a` never having been assigned, or having been deleted.
   *
   *  Besides one timeline per property, each handler also gets a single
   *  reserved enumeration timeline (keyed by `enumerationTimelineKey`, a
   *  Symbol so it can never collide with a real property name) whose
   *  writing only ever carries observers, never a value - it exists
   *  purely to track "who enumerated this object's keys" so they can be
   *  invalidated when a property is defined or removed.
   *
   ***************************************************************/

  function createTimelineWriting(time, writer) {
    return {
      time: time,
      // Which partial (or null, for external code) actually made this
      // writing - the tie-breaker when two writings share the same
      // declared `time` number (a parent and child defaulting to the same
      // level, most commonly) - see compareWritingToReader()/compareWriterOrder()
      // below.
      writer: typeof(writer) === 'undefined' ? null : writer,
      value: undefined,
      set: false,
      observers: null,
      timeline: null,
      next: null,
      previous: null,
      // Whether this writing is currently spliced into its timeline's own
      // linked list - see unlinkWriting()/spliceWritingIntoTimeline(). Kept
      // as an explicit flag rather than inferred from previous/next being
      // null, since a writing that's the sole entry in its timeline has
      // both null while still genuinely linked.
      linked: false,
      // Owning-repeater staleness (see repeater.dispose() and
      // finalizeTouchedStaleWritings()/finalizeStaleWritings()): true
      // while this writing is this repeater's own prior output, unlinked
      // from its timeline (same as any other invalidated writing - a
      // repeater's prior output is invisible to everyone the instant it's
      // known to be stale, not just to itself) but held onto, not
      // discarded, in case this repeater's current rerun writes this same
      // property again - reused (same object, relinked) instead of always
      // creating a fresh one. nextValue/hasNextValue buffer whatever this
      // run's own write(s) to the same property produce, within the one
      // partial that claimed it - deliberately not compared against
      // `value` (or notified) until that partial closes, so a property
      // set, unset, and set again within one partial's own execution
      // settles once against the real before/after, not once per
      // intermediate write.
      stale: false,
      hasNextValue: false,
      nextValue: undefined,
      // Whether the buffered write sets the property (false: deletes it).
      nextSet: false,
    };
  }

  function createTimeline(handler, key) {
    const writing = createTimelineWriting(0, null);
    const timeline = {
      key: key,
      handler: handler,
      first: writing,
      last: writing,
      // Cache pointer at the writing a reader/writer should start seeking
      // from - amortizes the common case where reads/writes at nearby
      // times cluster together, instead of always walking from `first`.
      currentWriting: writing,
    };
    writing.timeline = timeline;
    writing.linked = true;
    return timeline;
  }

  // A writing on an array's elements timeline holds operations (or, the
  // baseline, its content outright) instead of a value - see "Temporal
  // arrays" above.
  function createWritingFor(timeline, time, writer) {
    const writing = createTimelineWriting(time, writer);
    writing.timeline = timeline;
    if (timeline.isArray) {
      const baseline = time === 0 && writing.writer === null;
      writing.ops = baseline ? null : [];
      writing.content = baseline ? [] : null;
      // Every reader recorded here is flagged already - pending a check
      // that will compare against whatever is here by then - so settling
      // a change before it needn't visit them again (see
      // settleArrayReadersAfter()). Cleared by anything that could add an
      // unflagged one: a read recorded here, an entry moved here, or one
      // of its entries resolved.
      writing.observersAllFlagged = false;
    }
    return writing;
  }

  // Every writing has been retracted - reinstate a fresh time-0 anchor so
  // there is always somewhere to hang a dependency for future reads.
  function reanchorEmptyTimeline(timeline) {
    const writing = createWritingFor(timeline, 0, null);
    timeline.first = writing;
    timeline.last = writing;
    timeline.currentWriting = writing;
    writing.linked = true;
  }

  function getOrCreateTimeline(handler, key) {
    let timeline = handler.timelines[key];
    if (typeof(timeline) === 'undefined') {
      timeline = handler.timelines[key] = createTimeline(handler, key);
      // An object's value stays on its target until here - see "Lazy
      // timelines". (An array's other properties are moved when it is
      // created - see moveArrayPropertiesIntoTimelines().)
      if (typeof(handler.elements) === 'undefined') adoptTargetValue(handler, key, timeline.first);
    } else if (timeline.first === null) {
      reanchorEmptyTimeline(timeline);
    }
    return timeline;
  }

  /***************************************************************
   *
   *  Time as tree position - via O(1)-comparable order numbers
   *
   *  Repeaters form a forest: independent top-level repeaters each have a
   *  flat declared `time` (stage1/stage2/etc.), but a repeater created *as
   *  a child* has its own declared time entirely superseded by its
   *  position in the tree - a parent's time is really an interval its
   *  children subdivide. Two writings/positions are compared by their
   *  declared `time` number first; only when those are equal (a parent and
   *  child sharing a level, most commonly both defaulting to 0) does tree
   *  position break the tie.
   *
   *  Tree position used to mean literally walking each writer up to its
   *  root and comparing paths - correct, but O(depth) per comparison, on
   *  every read/write. Instead, every partial gets a single `orderNumber`
   *  within its root repeater's "partial chain" - a total order maintained
   *  incrementally as partials are created, so any two partials sharing a
   *  chain compare in O(1) via plain subtraction. This is the classic
   *  order-maintenance problem (Dietz & Sleator's "maintaining order in a
   *  list", simplified by Bender et al.) applied to repeater execution
   *  order instead of a plain list - see docs/plan-partial-repeaters.md.
   *
   ***************************************************************/

  // Every root repeater (no parent) owns one of these; every repeater
  // inherits its root's chainHead once, at creation time, and keeps it for
  // life - see repeat(). `id` is a stable, arbitrary tiebreaker for the
  // rare case of comparing writers from two entirely different root trees,
  // which have no real relative position at all beyond "consistently one
  // way or the other" (the "same-time writers" question from
  // docs/plan-time-aware-timelines.md - not solved here, just kept stable).
  function createChainHead(rootRepeater) {
    return {
      id: state.observerId++,
      count: 0,          // live partials currently occupying a chain slot
      first: null,        // lowest orderNumber
      last: null,          // highest orderNumber
      // The most recently activated partial anywhere in this chain - an
      // O(1) predecessor for the next brand-new insertion, valid because
      // execution within one root tree is always synchronous and
      // depth-first (see createNextPartial()/attachToCurrentParent()).
      executionCursor: null,

      // This pipeline's one, single time level - set once, here, from its
      // root repeater's own declared time (or 0), and never changed after
      // (an {independent: true} root with no declared time takes its
      // creator's level instead - see repeat(), set right after this).
      // Every repeater sharing this chainHead uses it - see repeater.time()
      // - since a pipeline was decided to always execute within exactly
      // one time level (nothing forces a nested repeater to ever declare a
      // different one; if something legitimately needs to run at an
      // earlier/later level, that's a *different* pipeline, owned by
      // whatever component requested it, not a child of this one).
      time: typeof(rootRepeater.options.time) !== "undefined" ? rootRepeater.options.time : 0,
      rootRepeater: rootRepeater,

      // This pipeline's own work, this wave - see "Repeater scheduling"
      // below for the full design. sortedQueue: repeaters needing attention,
      // sorted by repeater.firstPartial's live orderNumber (see
      // sortedQueueInsert/sortedQueuePopMin) - never the root repeater itself, which is
      // always earlier than anything that could be in here and is checked
      // directly instead (see drainActivePipeline). parkedRepeaters:
      // repeaters that arrived behind this pipeline's own wavefront,
      // waiting for the next wave (see scheduleWork). wavefront: the
      // firstPartial of the last-processed repeater this active session -
      // only meaningful while this chainHead === state.activePipeline.
      sortedQueue: [],
      parkedRepeaters: [],
      wavefront: null,

      // This chainHead's own membership in state.workQueue[time] - which
      // of its two lists (if either) it's currently sitting in, plus the
      // FIFO linkage within that list. null while fully idle (and while
      // this chainHead === state.activePipeline, mid-drain - see
      // ensurePipelineActiveOrParked()).
      queueMembership: null,
      nextQueued: null,
      previousQueued: null,
    };
  }

  // Plain JS numbers throughout, not BigInt - Number.MAX_SAFE_INTEGER is
  // already far beyond any realistic partial count, and keeps every
  // comparison a native subtraction.
  const chainOrderMaxInt = Number.MAX_SAFE_INTEGER;
  // Partials * 2 + 1 = MAXINT: the densest possible packing (every other
  // number used) still leaves exactly one free slot between neighbors.
  // Not expected to ever actually be reached - insertPartialIntoChain()
  // throws rather than silently violating the invariant if it somehow is.
  const chainMaxPartials = Math.floor((chainOrderMaxInt - 1) / 2);

  // Step used for an ordinary (non-blast) insertion - large while a chain
  // has hardly been touched, shrinking as it fills up. Coarse, fixed tiers
  // rather than a tuned continuous curve - there's no real workload yet to
  // calibrate one against.
  function chainSpacerFor(chainHead) {
    const pressure = chainHead.count / chainOrderMaxInt;
    if (pressure < 0.25) return 65536;
    if (pressure < 0.75) return 256;
    return 1;
  }

  // Insert a brand-new partial (never previously in any chain) into
  // `chainHead`, positioned immediately after whatever partial was most
  // recently active there. Correct because execution within one root tree
  // is always synchronous and depth-first: "whatever ran right before
  // this" really is the correct predecessor, no search needed. A partial
  // being *reconciled* against an old one never calls this - it just
  // inherits the old one's chain node directly, see createNextPartial().
  function insertPartialIntoChain(chainHead, partial) {
    if (chainHead.count >= chainMaxPartials) {
      throw new Error("Partial chain exhausted its order-number space (" + chainMaxPartials + " live partials)");
    }
    const predecessor = chainHead.executionCursor;
    const successor = predecessor !== null ? predecessor.orderNext : null;

    let orderNumber;
    if (predecessor === null) {
      orderNumber = 0; // first partial ever in this chain
    } else if (successor === null) {
      // Appending at the tail. At the very top of the number space (a
      // chain that has grown there over a long life), what's before it is
      // first drawn back - see releaseChainPressure().
      const spacer = chainSpacerFor(chainHead);
      if (predecessor.orderNumber + spacer > chainOrderMaxInt) {
        releaseChainPressure(chainHead, predecessor, true);
        if (predecessor.orderNumber >= chainOrderMaxInt) {
          throw new Error("Partial chain exhausted its order-number space");
        }
      }
      orderNumber = predecessor.orderNumber + Math.min(spacer, Math.ceil((chainOrderMaxInt - predecessor.orderNumber) / 2));
    } else {
      // No number left between the two: make room first (see
      // releaseChainPressure()), then insert into it.
      if (successor.orderNumber - predecessor.orderNumber < 2) releaseChainPressure(chainHead, predecessor);
      // A small step from the predecessor, not the midpoint: inserts come
      // in runs (a list body rebuilt with new children, say), each right
      // after the one before, all before the same successor - so whatever
      // is left of the gap ahead is where the rest of the run goes. The
      // midpoint would use up half of what's left with every insert; this
      // uses a 64th.
      const gap = successor.orderNumber - predecessor.orderNumber;
      orderNumber = predecessor.orderNumber + Math.max(1, Math.min(chainSpacerFor(chainHead), Math.floor(gap / 64)));
    }

    partial.orderNumber = orderNumber;
    partial.orderPrevious = predecessor;
    partial.orderNext = successor;
    if (predecessor !== null) predecessor.orderNext = partial; else chainHead.first = partial;
    if (successor !== null) successor.orderPrevious = partial; else chainHead.last = partial;
    chainHead.count++;
    chainHead.executionCursor = partial;
  }

  // How many nodes a release window spanning `span` order numbers may
  // hold, at most, before it's spread out (see releaseChainPressure()):
  // span^log2(2/T), for T = 1.5 - the thresholds of Bender, Cole, Demaine,
  // Farach-Colton and Zito, "Two Simplified Algorithms for Maintaining
  // Order in a List" (ESA 2002), where a window of 2^i numbers may hold
  // (2/T)^i nodes. So the larger a window, the sparser it must be - which
  // is what keeps releases cheap: a fixed density (an earlier version
  // stopped at 1/2) leaves a large window, once spread, with gaps of only
  // about 2, and a run of inserts at one spot then needs another release,
  // over the whole run so far, almost every time - quadratic in the run's
  // length (seconds, for a list of a few hundred new children). With these
  // thresholds a big window comes out sparse, every smaller window in it
  // sparser than its own threshold, and the releases that follow stay
  // small: O(log n) renumbered per insert, amortized. Never more than half
  // full either, so that every gap comes out at least 2.
  const chainReleaseExponent = Math.log2(2 / 1.5);
  function chainWindowCapacity(span) {
    return Math.min(span / 2, Math.pow(span, chainReleaseExponent));
  }
  const chainTailSlack = 1024;
  // The other way around: the smallest span that may hold `count` nodes.
  function chainWindowSpanFor(count) {
    return Math.ceil(Math.max(count * 2, Math.pow(count, 1 / chainReleaseExponent)));
  }

  // Widen the gaps around `center` (with no room left right after it) by
  // collecting a window of its order-chain neighbors and spreading them
  // evenly across the interval they currently span. Expands whichever side
  // currently has the smaller delta, so the window grows roughly
  // symmetrically, and keeps going until the window holds no more than
  // its span allows (see chainWindowCapacity()) - at most half full, so
  // the step between neighbors comes out at least 2, and every number in
  // the window is distinct afterwards. There is deliberately no cap on how many
  // nodes the search may visit - an earlier version stopped after a fixed
  // count and respread whatever it had, which is a no-op when those nodes
  // were already too dense for their span. That was fine for the flat
  // "squeeze siblings in before one anchor at the tail" shape (the window
  // reaches the chain's end and vents, see below), but not for a deeply
  // nested one: inserting a whole new subtree at the same spot every time,
  // with a stack of ancestors' trailing partials sitting right behind it,
  // the window never reached the tail, the numbers kept collapsing, and
  // two live partials eventually shared one - at which point two different
  // writers' writings reconcile onto each other as the same position (see
  // test/nested-chain-pressure.js, and cascade.application/demo's
  // RecursiveDemo where it surfaced as swapped DOM children).
  //
  // If the forward side ever runs off the real end of the chain, its
  // "successor" becomes the open space all the way up to MAXINT - which
  // satisfies the density condition immediately, and the window is spread
  // into previously untouched territory: a good deal more of it than the
  // window needs to be as sparse as it must (see chainWindowSpanFor()). So a
  // dense region near the tail vents into the unused range past it, with
  // no special case - but only so far: an earlier version spread such a
  // window all the way to MAXINT, which put the tail at the top of the
  // number space the first time a release reached it.
  //
  // `drawBack`: for a tail that has reached the top of the number space
  // (see insertPartialIntoChain()) - the window, found the same way, is
  // drawn back into the least span it may have, leaving what's past it
  // open again.
  function releaseChainPressure(chainHead, center, drawBack) {
    const x = center.orderNumber;

    let backwardEdge = center;
    let forwardEdge = center;
    let deltaBackward = 0;
    let deltaForward = 0;
    let visited = 1;
    let forwardExhausted = false;
    let backwardExhausted = false;

    function stepForward() {
      if (forwardEdge.orderNext === null) {
        deltaForward = chainOrderMaxInt - x;
        forwardExhausted = true;
        return;
      }
      forwardEdge = forwardEdge.orderNext;
      deltaForward = forwardEdge.orderNumber - x;
      visited++;
    }

    function stepBackward() {
      if (backwardEdge.orderPrevious === null) {
        backwardExhausted = true;
        return;
      }
      backwardEdge = backwardEdge.orderPrevious;
      deltaBackward = x - backwardEdge.orderNumber;
      visited++;
    }

    stepForward(); // always start by expanding forward

    while (
      !(forwardExhausted && backwardExhausted) &&
      visited > chainWindowCapacity(deltaForward + deltaBackward)
    ) {
      if (backwardExhausted) stepForward();
      else if (forwardExhausted) stepBackward();
      else if (deltaForward > deltaBackward) stepBackward();
      else stepForward();
    }

    const rangeStart = backwardEdge.orderNumber;
    // Run off the end, into the open space past the last node: only as far
    // as the window needs to be as sparse as it must - not all the way to
    // MAXINT, which would put the chain's tail at the very top of the
    // number space the first time a release reached it, with little room
    // left to append after it. A good deal more than the least it may
    // have, though (chainTailSlack): open space is what there's most of,
    // and a window left exactly as dense as it may be is released again
    // soon (measured: half as much time again on a list replaced whole).
    const rangeEnd = forwardExhausted
      ? Math.min(chainOrderMaxInt, Math.max(drawBack ? 0 : forwardEdge.orderNumber, rangeStart + chainWindowSpanFor(visited) * chainTailSlack))
      : forwardEdge.orderNumber;

    const collected = [];
    for (let node = backwardEdge; ; node = node.orderNext) {
      collected.push(node);
      if (node === forwardEdge) break;
    }
    const gapCount = collected.length - 1;
    if (gapCount <= 0) return; // nothing to spread out: a chain of one
    const step = (rangeEnd - rangeStart) / gapCount;
    for (let i = 0; i < collected.length; i++) {
      collected[i].orderNumber = Math.round(rangeStart + i * step);
    }
  }

  // Reassign `newPartial` the exact chain slot `oldPartial` occupied (same
  // orderNumber, same neighbors) - the reconciliation counterpart to
  // insertPartialIntoChain(): no count change, no renumbering, just a
  // reference swap, the same shape as writing.writer reassignment on a
  // reconciled property write.
  function inheritOrderChainNode(chainHead, newPartial, oldPartial) {
    newPartial.orderNumber = oldPartial.orderNumber;
    newPartial.orderPrevious = oldPartial.orderPrevious;
    newPartial.orderNext = oldPartial.orderNext;
    if (newPartial.orderPrevious !== null) newPartial.orderPrevious.orderNext = newPartial; else chainHead.first = newPartial;
    if (newPartial.orderNext !== null) newPartial.orderNext.orderPrevious = newPartial; else chainHead.last = newPartial;
    chainHead.executionCursor = newPartial;
  }

  // Remove a genuinely retracted partial's slot from its chain for good -
  // its number becomes free for reuse by whatever eventually falls between
  // its old neighbors. See finalizeChildren()/retractPartialChainSlot().
  function removePartialFromChain(chainHead, partial) {
    if (partial.orderPrevious !== null) partial.orderPrevious.orderNext = partial.orderNext; else chainHead.first = partial.orderNext;
    if (partial.orderNext !== null) partial.orderNext.orderPrevious = partial.orderPrevious; else chainHead.last = partial.orderPrevious;
    if (chainHead.executionCursor === partial) chainHead.executionCursor = partial.orderPrevious || partial.orderNext || null;
    partial.orderPrevious = null;
    partial.orderNext = null;
    chainHead.count--;
  }

  // Reposition an *already-live* chain member to reflect "right here,
  // right now", rather than wherever it happened to land whenever it was
  // last positioned - needed by attachToCurrentParent() once a parent's
  // reconciliation has broken (see there): a relinked-but-not-rerun
  // child's own rightmostPartial otherwise keeps whatever orderNumber it
  // was assigned the last time it actually ran, which can be arbitrarily
  // far behind (this chain is shared and grows for the app's whole
  // lifetime, not reset per run) the *current* run's real execution
  // order. Left uncorrected, a sibling's fresh write positioned right
  // after this child (via insertPartialIntoChain's own
  // "immediately after executionCursor" rule) can end up with a *larger*
  // orderNumber than this child's own stale one - so when this child
  // later reads that value, seekWriting's "largest writing at time <= my
  // own position" rule silently treats the fresh write as not-yet-
  // happened from this child's (stale) vantage point, even though it
  // already ran. Plain remove-then-insert: removePartialFromChain
  // unlinks it (rolling back executionCursor first, if this partial
  // happened to be sitting there), then insertPartialIntoChain re-adds
  // it as if fresh, immediately after wherever execution actually is
  // now - count is left correct since one decrements and the other
  // increments it back.
  function movePartialToCurrentPosition(chainHead, partial) {
    removePartialFromChain(chainHead, partial);
    insertPartialIntoChain(chainHead, partial);
  }

  // Order two writers (partials, or null for external code) when they
  // share a chain (the common case - same root tree): prefer the always-
  // correct structural (parent/sibling) walk - see structuralCompareWriterOrder's
  // own comment; O(depth), siblings compared by their position numbers -
  // falling back to the O(1) orderNumber only when structural
  // genuinely can't tell (neither writer currently findable in a confirmed-
  // or-pending list - e.g. both retracted). Order-number is a fast, best-
  // effort hint, not the source of truth right now: a whole reordered
  // subtree can leave it genuinely wrong, not just stale - see
  // attachToCurrentParent()'s own eager-retraction handling of that, and
  // this file's own git history for the concrete failures that surfaced
  // from trying to trust it through a reorder instead. Different root
  // trees have no real relative position; fall back to a stable,
  // arbitrary-but-consistent comparison via each chain's own id so
  // ordering is at least deterministic.
  function compareWriterOrder(writerA, writerB) {
    if (writerA === writerB) return 0;
    if (writerA === null) return -1;
    if (writerB === null) return 1;
    const chainA = writerA.repeater.chainHead;
    const chainB = writerB.repeater.chainHead;
    if (chainA !== chainB) return chainA.id - chainB.id;

    const structural = structuralCompareWriterOrder(writerA, writerB);
    if (structural !== null) return structural;
    return writerA.orderNumber - writerB.orderNumber;
  }

  // Walk a writer (a partial, or a bare top-level repeater) up to its
  // root purely via structural parent/sibling pointers (parentRepeater,
  // previousSibling/nextSibling on the *confirmed* children list) -
  // completely independent of orderNumber/chainHead bookkeeping - see
  // structuralCompareWriterOrder() below.
  function structuralWriterPath(writer) {
    const path = [];
    let node = writer;
    while (node) {
      path.push(node);
      node = node.parentRepeater;
    }
    return path; // [writer, its owning repeater's parent, ..., root]
  }

  // Which of two known siblings (both, at some point, owned by
  // parentRepeater) comes first in its *confirmed* children list - by
  // their position numbers there (see appendToChildList()), in O(1).
  //
  // A sibling not found there at all is either retracted (genuinely gone,
  // no relative order to report) or still sitting, unclaimed, in
  // parentRepeater.pendingChildren - this run just hasn't reattached it
  // yet (see attachToCurrentParent()). The second case *is* decidable:
  // "not yet reattached this run" always sorts after anything already
  // confirmed here, since execution hasn't reached it in the new order -
  // and if the *other* sibling is confirmed, that settles it outright.
  // Both still pending, in the same pending list: no fresh execution order
  // between them yet, but the previous run's is still there - that list is
  // the very one that run appended them to (dispose() hands it over
  // whole), position numbers and all - and it's where their writings
  // still are, until this run reaches them. Otherwise the question is open
  // - "can't tell structurally", not "equal".
  function structuralCompareSiblings(parentRepeater, a, b) {
    const list = parentRepeater.children;
    const aConfirmed = a.childList === list;
    const bConfirmed = b.childList === list;
    if (aConfirmed && bConfirmed) return a.siblingIndex < b.siblingIndex ? -1 : 1;
    if (aConfirmed) return -1;
    if (bConfirmed) return 1;
    const pendingList = parentRepeater.pendingChildren;
    if (a.childList === pendingList && b.childList === pendingList) return a.siblingIndex < b.siblingIndex ? -1 : 1;
    const aPending = a.listMembership === "pending";
    const bPending = b.listMembership === "pending";
    if (aPending && !bPending) return 1;
    if (bPending && !aPending) return -1;
    return null;
  }

  // Writer execution order from the tree itself - what compareWriterOrder()
  // relies on: O(depth), siblings compared by their position numbers (see
  // structuralCompareSiblings()), and correct by construction since it
  // never depends on any order-number bookkeeping being right (which a
  // reordered subtree can leave wrong). Returns -1/0/1, or null when it genuinely can't tell
  // (different roots entirely, or one/both writers no longer structurally
  // findable - e.g. retracted - in which case there's nothing to check
  // compareWriterOrder's own answer against).
  function structuralCompareWriterOrder(writerA, writerB) {
    if (writerA === writerB) return 0;
    if (writerA === null) return -1;
    if (writerB === null) return 1;
    const pathA = structuralWriterPath(writerA);
    const pathB = structuralWriterPath(writerB);
    let ia = pathA.length - 1;
    let ib = pathB.length - 1;
    if (pathA[ia] !== pathB[ib]) return null; // different roots - no relation to check
    while (ia >= 0 && ib >= 0 && pathA[ia] === pathB[ib]) {
      ia--;
      ib--;
    }
    if (ia < 0 || ib < 0) {
      // One path is a prefix of the other - an ancestor's own writes
      // always precede anything its descendant writes.
      return ia < 0 ? -1 : 1;
    }
    const commonParent = pathA[ia + 1];
    return structuralCompareSiblings(commonParent, pathA[ia], pathB[ib]);
  }

  // Parallel pipelines. Two pipelines (different chainHeads) at the same
  // time level have no execution order relating them - neither is before
  // the other. The rule that makes that consistent:
  //
  //  - A timeline may hold same-level writings from at most one pipeline
  //    at a time (enforced when a writing is spliced in - see
  //    spliceWritingIntoTimeline()). So a level's own writings are always
  //    ordered within a single chain, never across two.
  //  - A reader in some *other* pipeline at that level sees the owning
  //    pipeline's latest writing there - the whole level counts as before
  //    it, exactly like a lower time level does.
  //
  // External writes (writer null - outside any repeater, or at initial time
  // via accessInitialValues()) belong to no pipeline: they are the time-0
  // baseline, visible to everyone, and claim nothing.
  //
  // This is where a writing sits relative to a position (readTime, reader):
  // by declared time first, tree position as the tie-breaker; negative -
  // before it (visible to a reader there), zero - that exact slot,
  // positive - after it. The read walk (seekWriting), exact-slot lookup,
  // splicing, and the overtaken-reader checks (migrateOvertakenObserversFor,
  // ...) all go through here, so they always agree about where a reader in
  // a parallel pipeline stands. The parallel branch below only ever decides
  // a reader-vs-writing question: splicing a writing next to a parallel
  // pipeline's same-level writings is exactly what the single-owner rule
  // rejects, so two writings are never ordered across pipelines.
  function compareWritingToReader(writingTime, writingWriter, readTime, reader) {
    if (writingTime !== readTime) return writingTime - readTime;
    if (writingWriter !== null && reader !== null
        && writingWriter.repeater.chainHead !== reader.repeater.chainHead) {
      return -1;
    }
    return compareWriterOrder(writingWriter, reader);
  }

  // Resolve the writing valid for `time`/`writer`: the writing with the
  // largest position `<= (time, writer)`, walking from the cached
  // `currentWriting` via `next`/`previous` and updating the cache to
  // match. There is always at least a time-0 writing once the timeline
  // exists, so this never needs to return null - self-healing if every
  // writing has been retracted since the timeline was last looked up
  // (callers like hasTimelineValue/readTimelineValue look the timeline up
  // directly, without going through getOrCreateTimeline first).
  //
  // `time === Infinity` (external reads - see currentReadTime()) skips the
  // walk entirely: there's nothing to tie-break against infinity, it's
  // always the timeline's latest writing, full stop.
  //
  // No special-casing needed here for a repeater's own stale writings
  // (see repeater.dispose()/finalizeStaleWritings()) - those are unlinked
  // from the timeline the moment they're marked stale (same "reruns must
  // fully retract, not merely unset" invariant as always: a repeater's
  // prior output must not be visible to *anyone* - not just itself - the
  // instant it's known to be invalidated, even before the repeater gets a
  // chance to actually rerun and confirm or replace it), so an ordinary
  // walk already skips straight past them to whatever's genuinely still
  // current underneath.
  function seekWriting(timeline, time, writer) {
    if (typeof(writer) === 'undefined') writer = null;
    if (timeline.currentWriting === null) {
      reanchorEmptyTimeline(timeline);
    }
    if (time === Infinity) {
      return timeline.currentWriting = timeline.last;
    }
    let writing = timeline.currentWriting;
    if (compareWritingToReader(writing.time, writing.writer, time, writer) <= 0) {
      while (writing.next !== null && compareWritingToReader(writing.next.time, writing.next.writer, time, writer) <= 0) {
        writing = writing.next;
      }
    } else {
      while (compareWritingToReader(writing.time, writing.writer, time, writer) > 0) {
        writing = writing.previous;
      }
    }
    timeline.currentWriting = writing;
    return writing;
  }

  // Is there already a writing at exactly this position? Compares by tree
  // position (compareWritingToReader), not writer object identity - a leaf
  // repeater's own single partial is a fresh object every rerun, but it
  // occupies the same slot each time and must reconcile against its own
  // previous writing, not accumulate a new one forever.
  function findExactWriting(timeline, time, writer) {
    const writing = seekWriting(timeline, time, writer);
    return compareWritingToReader(writing.time, writing.writer, time, writer) === 0 ? writing : null;
  }

  // Splice a writing (new or previously unlinked) into its timeline at its
  // own `.time`/`.writer` position, keeping writings ordered. Shared by
  // insertion and by relinking a retracted writing that turned out to be
  // reusable.
  function spliceWritingIntoTimeline(timeline, writing) {
    const previous = seekWriting(timeline, writing.time, writing.writer);
    const next = previous.next;
    // A level's writings form one contiguous run, so if another pipeline
    // owns this level of this timeline, one of the two neighbors is its
    // (see compareWritingToReader(): the seek above lands a parallel
    // writer right after the owner's last writing at this level).
    if (writing.writer !== null) {
      throwIfParallelOwner(timeline, writing, previous);
      if (next !== null) throwIfParallelOwner(timeline, writing, next);
    }
    writing.previous = previous;
    writing.next = next;
    previous.next = writing;
    if (next !== null) {
      next.previous = writing;
    } else {
      timeline.last = writing;
    }
    timeline.currentWriting = writing;
    writing.linked = true;
    if (timeline.isArray) arrayWritingLinked(timeline, writing);
  }

  // See compareWritingToReader(): a timeline's writings at one time level
  // must all come from a single pipeline. Two parallel pipelines writing
  // the same property at the same level have no order between them, so
  // there's no consistent answer to which value either of them - or any
  // reader - should see. Claimed only while live: once the owner's
  // writings are retracted, another pipeline may take the level over.
  function throwIfParallelOwner(timeline, writing, neighbor) {
    if (neighbor.writer === null || neighbor.time !== writing.time) return;
    const owner = neighbor.writer.repeater;
    const intruder = writing.writer.repeater;
    if (owner.chainHead === intruder.chainHead) return;
    throw new Error(
      (timeline.isArray ? "Array elements are" : "Property '" + timeline.key + "' is") + " already written at time level " + writing.time +
      " by repeater '" + (owner.chainHead.rootRepeater.description || "unnamed") + "'s pipeline;" +
      " repeater '" + (intruder.description || "unnamed") + "' belongs to a different pipeline at the same" +
      " time level and cannot write it too. Parallel pipelines may read each other's properties" +
      " (seeing the latest writing), but each property has one writer pipeline per time level."
    );
  }

  function insertNewWriting(timeline, time, writer) {
    const writing = createWritingFor(timeline, time, writer);
    spliceWritingIntoTimeline(timeline, writing);
    return writing;
  }

  // Re-splice a writing at wherever its (possibly just-reassigned) writer
  // now positions it. A stale writing being reused across a rerun (see
  // repeater.dispose()/finalizeStaleWritings()) was unlinked the moment it
  // was marked stale, so the common case here is a genuinely-unlinked
  // writing needing nothing more than a fresh splice - but a *second*
  // write to the same property within one run (see setHandlerObject's own
  // context.writings check) finds it already relinked from the first
  // touch, so this still needs to detach it from wherever it currently
  // sits before re-inserting it, the same as an ordinary already-linked
  // writing being moved would.
  //
  // An array writing relinked right back after the writing it was after
  // (retouchSubtreeWritings() relinks every writing of a child attached
  // for the first time, say) changes no content anywhere - so the
  // elements' cursor (see moveArrayCursor()), dropped by the unlinking,
  // is put back as it was.
  function relinkWriting(writing) {
    const timeline = writing.timeline;
    if (writing.linked) {
      const previous = writing.previous;
      const cursorWriting = timeline.isArray ? timeline.cursorWriting : null;
      const cursorContent = timeline.isArray ? timeline.cursorContent : null;
      unlinkWriting(writing);
      spliceWritingIntoTimeline(timeline, writing);
      if (cursorWriting !== null && writing.previous === previous) {
        timeline.cursorWriting = cursorWriting;
        timeline.cursorContent = cursorContent;
      }
      return;
    }
    spliceWritingIntoTimeline(timeline, writing);
  }

  // A writing's "effective" value for comparison purposes - whatever a
  // fresh read of it would see right now (see hasTimelineValue/
  // readTimelineValue), not necessarily what's already committed to
  // `.value`/`.set` (a stale writing mid-reuse only has its real answer in
  // nextValue until its owning partial closes - see
  // finalizeTouchedStaleWritings()).
  function writingEffectiveValue(writing) {
    if (writing.hasNextValue) return { set: writing.nextSet, value: writing.nextSet ? writing.nextValue : undefined };
    return { set: writing.set, value: writing.value };
  }

  function writingsHaveSameEffectiveValue(a, b) {
    const ea = writingEffectiveValue(a);
    const eb = writingEffectiveValue(b);
    if (ea.set !== eb.set) return false;
    if (!ea.set) return true;
    return sameAsPrevious(ea.value, eb.value);
  }

  // A writing that just landed at `writing.previous`'s immediate successor
  // position (whether freshly inserted, or a stale writing just reused at
  // a new position - see setHandlerObject's own two call sites) may have
  // "overtaken" some of writing.previous's existing readers: a reader
  // whose own read position is after `writing`'s position resolved to
  // `writing.previous` only because `writing` didn't exist yet at read
  // time (see collectOvertakenPropertyObservers's own comment for why only
  // the immediate predecessor's observers can ever be affected). Left
  // uncorrected, that reader's dependency stays pinned to `writing.previous`
  // forever - it never learns `writing` is now the closer, correct answer,
  // so a later write to `writing` alone (never touching `writing.previous`
  // again) would silently fail to reach it.
  //
  // Strictly-after (`> 0`), not at-or-after: a recorded entry whose
  // position *equals* writing's own can only be writing's own writer
  // reading this same timeline earlier in its own execution, then writing
  // it later in that same run (the ordinary read-then-write shape every
  // leaf repeater in renderOnto.js uses) - two distinct writers can never
  // compare equal (the order-chain invariant gives every live partial a
  // unique orderNumber; the one case that isn't ruled out that way,
  // writer===null for two different external writes, can't reach here in
  // the first place, since two external writes to the same property always
  // land on the very same already-exact-matching writing - see
  // setHandlerObject's `justInserted` comment). Treating a self-entry as
  // overtaken would mean invalidating - mid-execution - the very writer
  // that just produced this value, for a dependency that was never
  // actually stale.
  //
  // Whether deferring `entry`'s invalidation (flagging it, rather than
  // firing it right away) could ever matter - i.e. whether `entry` is a
  // genuine member of the *same* wavefront-ordered tree as whatever is
  // causing this settlement (`referenceWriter`). It isn't enough for
  // `entry` to belong to a repeater's partial at all: two repeaters with
  // no shared chainHead (see "Time as tree position" above) have no
  // execution sequence connecting them - nothing about "wait, something
  // between here and there might still undo this" applies, because there
  // is no "in between" for unrelated trees, only compareWriterOrder's own
  // arbitrary-but-stable chain-id tiebreak. Deferring such an entry
  // wouldn't be unsafe, just pointless complexity with no payoff - so it's
  // grouped with invalidators (see below) as "eager", not "deferred".
  // `referenceWriter === null` (an external, non-repeater write) means
  // there's no tree at all on the writing side either, so nothing gets
  // deferred relative to it.
  function entryNeedsDeferredTreatment(entry, referenceWriter) {
    return entry.observer.type === "partial"
      && referenceWriter !== null
      && entry.observer.repeater.chainHead === referenceWriter.repeater.chainHead;
  }

  // Whether a stale writing about to be reused (see setHandlerObject's
  // staleQueue branch) actually needs to be retired instead - i.e.
  // whether it currently has *any* observer that entryNeedsDeferredTreatment
  // would defer. If not - no observers at all, or every current observer
  // is eager-eligible (an invalidator, or same-time legacy code in an
  // unrelated chain) - reusing it in place is exactly as safe as it
  // always was: finalizeTouchedStaleWritings' own eager notify-if-
  // different is the right treatment for all of them anyway, so there's
  // no reason to pay for a fresh writing object and a retire/settle pass
  // just to arrive at the same outcome. `writer` is the same reference
  // the candidate's own `.writer` is about to be reassigned to (see the
  // `writing.stale` branch just below), so checking against it here
  // rather than the candidate's own (about-to-be-stale) writer gives the
  // right answer for what it's *becoming*, not what it used to be.
  function staleWritingNeedsRetirement(candidate, writer) {
    if (candidate.observers === null) return false;
    return collectOvertakenPropertyObservers(candidate, () => true)
      .some((entry) => entryNeedsDeferredTreatment(entry, writer));
  }

  // What happens to an overtaken entry:
  //
  //  - Same effective value either way: always just repoint, silently, no
  //    matter which kind of entry it is - nothing observable changes, and
  //    any *later* writing that further supersedes this one gets its own
  //    independent chance to notice and re-check, since the entry simply
  //    follows wherever it's currently parked.
  //  - Different value, not eligible for deferred treatment (see
  //    entryNeedsDeferredTreatment - an invalidator, whose `time ===
  //    Infinity` read means it always wants "whatever's latest, right
  //    now" and was never part of any tree-position ordering to begin
  //    with; or a partial from an entirely unrelated chain): repoint AND
  //    invalidate right now, same as this always worked - neither has any
  //    notion of "the wavefront hasn't reached it yet" to wait for.
  //  - Different value, same-tree partial entry: do NOT repoint or
  //    invalidate yet - flag it instead (flagRepeaterEntry) and leave it
  //    exactly where it is. A's change might still be undone by B before
  //    execution ever actually reaches this reader (see the A/B/C
  //    discussion this came out of) - repointing or invalidating this
  //    early would be exactly "invalidation traveling faster than the
  //    computation front". Left parked on `previous`, the entry stays
  //    correctly, automatically covered by `previous`'s own ordinary
  //    invalidation too: if `previous` itself later genuinely changes
  //    before the flag is ever resolved, that fires directly, for real,
  //    bypassing the flag entirely - exactly as it should.
  //
  // Shared by migrateOvertakenObserversFor (an existing dependency
  // overtaken by a closer writing) and retireWritingOnto (a stale writing
  // that couldn't safely be reused, so a fresh writing takes its place at
  // the same slot instead) - to `oldWriting`'s own observers, the two
  // situations look identical: some other writing (`newWriting`) is now
  // the correct answer instead of `oldWriting`.
  function settleOvertakenObservers(oldWriting, newWriting, entries) {
    if (entries.length === 0) return;
    const sameValue = writingsHaveSameEffectiveValue(oldWriting, newWriting);
    // Every reader told before any of them reruns (see
    // invalidateDownstreamEnumerationObservers()).
    postponeInvalidationsAndDo(() => entries.forEach((entry) => {
      if (entry.flagged) return; // already pending a deferred recheck - let that recheck re-seek fresh rather than layering another guess on top
      if (sameValue) {
        relocatePropertyObserverEntry(oldWriting, newWriting, entry);
        return;
      }
      if (entryNeedsDeferredTreatment(entry, newWriting.writer)) {
        flagRepeaterEntry(entry.observer.repeater, entry, oldWriting);
      } else {
        relocatePropertyObserverEntry(oldWriting, newWriting, entry);
        invalidateObserver(entry.observer, newWriting.timeline.handler.proxy, newWriting.timeline.key);
      }
    }));
  }

  function migrateOvertakenObserversFor(writing) {
    if (writing.timeline.isArray) {
      settleArrayChange(writing, writing.writer);
      return;
    }
    const previous = writing.previous;
    if (previous === null) return;
    const overtaken = collectOvertakenPropertyObservers(
      previous,
      (entryTime, entryWriter) => compareWritingToReader(writing.time, writing.writer, entryTime, entryWriter) < 0
    );
    settleOvertakenObservers(previous, writing, overtaken);
  }

  // A stale writing this repeater could have reused (see setHandlerObject's
  // staleQueue branch) but didn't, because it still had live observers -
  // reusing it would have meant mutating its `.value` in place and then
  // having to decide, immediately and unconditionally, whether to notify
  // them (see finalizeTouchedStaleWritings) - exactly the eager treatment
  // a tree-ordered (partial-type) observer must never get. So the old
  // writing was abandoned outright instead (unlinked, its own `.value`
  // frozen exactly as it was) and `newWriting` was inserted fresh at that
  // same slot. Every one of `oldWriting`'s observers - unconditionally,
  // not just ones positioned after `newWriting` - needs to move onto
  // `newWriting` now that it's the real answer for that slot; there's no
  // positional filter here the way migrateOvertakenObserversFor has, since
  // `oldWriting` isn't being *overtaken from some positions on*, it's
  // being fully retired.
  function retireWritingOnto(oldWriting, newWriting) {
    if (oldWriting.observers === null) return;
    const allEntries = collectOvertakenPropertyObservers(oldWriting, () => true);
    settleOvertakenObservers(oldWriting, newWriting, allEntries);
  }

  function getOrCreateExactWriting(handler, key, time, writer) {
    const timeline = getOrCreateTimeline(handler, key);
    return findExactWriting(timeline, time, writer) || insertNewWriting(timeline, time, writer);
  }

  // Enumeration doesn't get its own multi-writing, spliced timeline the
  // way properties - and array elements (see "Temporal arrays") - do: a
  // repeater's own enumeration writing would need the same
  // staleWritings-style reconciliation across reruns that those get via
  // dispose(), and a writing of its own; without it, old reruns' writings would
  // just accumulate, pointing at partials no longer in the live
  // order-number chain - exactly what an earlier attempt at this ran into,
  // caught by the structural order verifier). There's still just the one,
  // permanently reused writing per handler - but instead of firing every
  // one of its observers unconditionally on any key add/remove, this only
  // fires the ones positioned strictly *after* the change (compareWritingToReader
  // > 0), leaving readers that already ran before it untouched. Always
  // eager, never flagged: flagging only pays off when there's a genuinely
  // fresher writing to defer resolution against later (see
  // resolveFlaggedRepeater's own live re-seek) - with a single writing
  // that's never replaced, that resolution would always trivially resolve
  // back to itself and never detect a real change.
  //
  // Every reader told before any of them reruns - as a property write tells
  // its readers (see defaultDependencyInterface.js's invalidateObservers()):
  // told one by one, the first reran on the spot, and whatever it changed
  // reran a reader still to be told - once for that, and once more when it
  // was told of the key itself.
  function invalidateDownstreamEnumerationObservers(writing, time, writer, proxy, key) {
    if (writing.observers === null) return;
    if (state.blockInvalidation > 0) return;
    const downstream = collectOvertakenPropertyObservers(
      writing,
      (entryTime, entryWriter) => compareWritingToReader(time, writer, entryTime, entryWriter) < 0
    );
    state.postponeInvalidation++;
    try {
      downstream.forEach((entry) => invalidateObserver(entry.observer, proxy, key));
    } finally {
      state.postponeInvalidation--;
    }
    proceedWithPostponedInvalidations();
  }

  // Fully remove a writing from its timeline. Unlike marking a writing
  // unset, this makes reads transparently fall through to whatever writing
  // is now nearest below it - retracting a writing (a repeater no longer
  // has anything to say about this property) is not the same as asserting
  // that the property has no value.
  function unlinkWriting(writing) {
    const timeline = writing.timeline;
    if (timeline.isArray) arrayWritingUnlinking(timeline, writing);
    if (writing.previous !== null) {
      writing.previous.next = writing.next;
    } else {
      timeline.first = writing.next;
    }
    if (writing.next !== null) {
      writing.next.previous = writing.previous;
    } else {
      timeline.last = writing.previous;
    }
    if (timeline.currentWriting === writing) {
      timeline.currentWriting = writing.previous || writing.next || null;
    }
    writing.previous = null;
    writing.next = null;
    writing.linked = false;
  }

  function getOrCreateTimelineWriting(handler, key, time, writer) {
    return seekWriting(getOrCreateTimeline(handler, key), time, writer);
  }

  function getOrCreateEnumerationTimelineWriting(handler, time, writer) {
    return seekWriting(getOrCreateTimeline(handler, enumerationTimelineKey), time, writer);
  }

  /***************************************************************
   *
   *  Lazy timelines
   *
   *  Most properties of most objects are never read by a repeater, nor
   *  written by one: an object's data stays on its target, as plain
   *  properties, and a property only gets a timeline once it needs one -
   *  when a repeater first reads it (a dependency needs a writing to be
   *  recorded on) or when it is first written anywhere but the baseline
   *  (time 0, no writer). Its value then moves into the timeline's
   *  baseline writing, and the target keeps `movedToTimeline` in its
   *  place. Until then it is read from, written to and deleted from the
   *  target directly.
   *
   *  So, for an object's own enumerable property with a string key:
   *   - no timeline: its value is on the target.
   *   - a timeline: the target holds `movedToTimeline`, or a function -
   *     accessor properties (getters/setters) and methods (function
   *     values, e.g. onChange/onDispose/onEstablish hooks) are never
   *     moved, and are what a read falls back to when the timeline has no
   *     value.
   *
   *  A moved value is always attributed to time 0/external, regardless of
   *  whether observable() was itself called from inside a repeater - it is
   *  the object's baseline starting value, not something the calling
   *  repeater computed.
   *
   ***************************************************************/

  // The descriptor of a value that lives on the target - one that would
  // move into a timeline, should the property get one.
  function lazyValueDescriptor(target, key) {
    if (typeof(key) !== 'string') return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(target, key);
    if (typeof(descriptor) === 'undefined'
        || !descriptor.enumerable
        || !descriptor.writable // Also false for an accessor.
        || typeof(descriptor.value) === 'function') {
      return undefined;
    }
    return descriptor;
  }

  // Move the target's value for `key`, if it has one, into `writing` - the
  // baseline writing of the timeline just created for it.
  function adoptTargetValue(handler, key, writing) {
    const descriptor = lazyValueDescriptor(handler.target, key);
    if (typeof(descriptor) === 'undefined') return;
    writing.value = descriptor.value;
    writing.set = true;
    handler.target[key] = movedToTimeline;
  }

  // Whether the target only holds the place of `key` - asked for a key
  // that has a timeline.
  function isMovedToTimeline(target, key) {
    if (!Object.prototype.hasOwnProperty.call(target, key)) return false;
    return Object.getOwnPropertyDescriptor(target, key).value === movedToTimeline;
  }

  // What a read of `key` falls back to when its timeline has no value:
  // whatever the target itself has - a method, typically - or inherits.
  function valueLeftOnTarget(target, key) {
    const value = target[key];
    if (value !== movedToTimeline) return value;
    const prototype = Object.getPrototypeOf(target);
    return prototype === null ? undefined : prototype[key];
  }

  function isLeftOnTarget(target, key) {
    if (!isMovedToTimeline(target, key)) return key in target;
    const prototype = Object.getPrototypeOf(target);
    return prototype !== null && key in prototype;
  }

  // Whether an object has a value for `key` at `time`/`writer`, wherever
  // it is kept.
  function hasObjectValue(handler, key, time, writer) {
    if (typeof(handler.timelines[key]) !== 'undefined') return hasTimelineValue(handler, key, time, writer);
    return typeof(lazyValueDescriptor(handler.target, key)) !== 'undefined';
  }

  // The keys an object has a value for at `time`/`writer` (and those of
  // whatever else is on its target): the target's own, in their order,
  // then those only ever written to a timeline.
  function objectKeys(handler, time, writer) {
    const target = handler.target;
    const timelines = handler.timelines;
    const keys = [];
    Object.keys(target).forEach(function(key) {
      const timeline = timelines[key];
      if (typeof(timeline) === 'undefined'
          || !isMovedToTimeline(target, key)
          || seekWriting(timeline, time, writer).set) {
        keys.push(key);
      }
    });
    for (let key in timelines) {
      if (seekWriting(timelines[key], time, writer).set
          && !Object.prototype.propertyIsEnumerable.call(target, key)) {
        keys.push(key);
      }
    }
    return keys;
  }

  // Replace the values still on an object's target - silently, as
  // writeTimelineValueSilently() does for those in timelines.
  function translateTargetValuesSilently(handler, translate) {
    const target = handler.target;
    Object.keys(target).forEach(function(key) {
      if (typeof(handler.timelines[key]) !== 'undefined') return;
      const descriptor = lazyValueDescriptor(target, key);
      if (typeof(descriptor) === 'undefined') return;
      const translated = translate(descriptor.value);
      if (translated !== descriptor.value) target[key] = translated;
    });
  }


  /***************************************************************
   *
   *  Timeline read/write interface
   *
   *  A small wrapper API so internal bookkeeping code - like the rebuild
   *  reference-translation step in finishRebuilding below - reads and
   *  writes a handler's property values through here, instead of poking at
   *  raw timeline writings (or, worse, a raw `target`) directly. Callers
   *  that go through here don't need to know about currentWriting, seeking,
   *  or any future caching - they just read or write "the value of this
   *  property on this handler" at a given time.
   *
   *  These are silent: they do not invalidate observers or emit change
   *  events. They exist for patching up already-written values (e.g.
   *  resolving a temporary object reference to its established
   *  counterpart), not for performing a new observable write - use the
   *  proxy itself (going through setHandlerObject) for that.
   *
   ***************************************************************/

  function hasTimelineValue(handler, key, time, writer) {
    const timeline = handler.timelines[key];
    if (typeof(timeline) === 'undefined') return false;
    const writing = seekWriting(timeline, time, writer);
    // hasNextValue - a buffered, not-yet-finalized write from this run
    // (see finalizeStaleWritings()) - is this property's real current
    // value regardless of who's asking; only the *notification* of
    // whether it net-changed from before is deferred, not its visibility
    // to a fresh read.
    return writing.hasNextValue ? writing.nextSet : writing.set;
  }

  function readTimelineValue(handler, key, time, writer) {
    const timeline = handler.timelines[key];
    if (typeof(timeline) === 'undefined') return undefined;
    const writing = seekWriting(timeline, time, writer);
    if (writing.hasNextValue) return writing.nextSet ? writing.nextValue : undefined;
    return writing.set ? writing.value : undefined;
  }

  function writeTimelineValueSilently(handler, key, value, time, writer) {
    const writing = getOrCreateExactWriting(handler, key, time, writer);
    writing.value = value;
    writing.set = true;
  }

  // All property keys (excluding the reserved enumeration timeline) that
  // currently hold a value as of `time`/`writer`.
  function timelineDataKeys(handler, time, writer) {
    const keys = [];
    for (let key in handler.timelines) {
      if (seekWriting(handler.timelines[key], time, writer).set) keys.push(key);
    }
    return keys;
  }

  // What time a write happens "at": the current context's own time if it
  // declares one (a repeater/invalidator), else time 0 - external, outside-
  // any-repeater writes always land at the baseline, feeding the pipeline
  // as fresh input for time>0 repeaters to pick up.
  function currentTime() {
    const context = state.context;
    return (context && typeof(context.time) === "function") ? context.time() : 0;
  }

  // What time a read happens "at": same as currentTime() inside a
  // repeater/invalidator, but external reads (outside any repeater) see the
  // latest writing rather than the baseline - the pipeline's fully-settled
  // output, not its raw input. seekWriting naturally walks all the way to
  // `last` for an unbounded time.
  function currentReadTime() {
    const context = state.context;
    return (context && typeof(context.time) === "function") ? context.time() : Infinity;
  }

  // The current partial, for tie-breaking writings that share the same
  // declared time (see "Time as tree position" above) - null for external
  // code or while inside an invalidator (which doesn't participate in the
  // repeater tree).
  function currentWriter() {
    const context = state.context;
    return (context && context.type === "partial") ? context : null;
  }


  // Where an access to this object happens - see "Timeless and temporal
  // objects". For a timeless one: always from outside, whoever does it - a
  // write at the baseline, a read of what is there, and no repeater
  // keeping a writing of its own (so nothing of it is retracted with one).
  function writeTimeOf(handler) {
    return handler.timeless ? 0 : currentTime();
  }

  function readTimeOf(handler) {
    return handler.timeless ? Infinity : currentReadTime();
  }

  function writerOf(handler) {
    return handler.timeless ? null : currentWriter();
  }

  function writingContextOf(handler) {
    return handler.timeless ? null : state.context;
  }


  /***************************************************************
   *
   *  Object Handlers
   *
   ***************************************************************/


  /***************************************************************
   *
   *  Prototype members
   *
   *  A read that finds a member of an object's prototypes - a method, a
   *  getter - with nothing of the object's own by that name, and no
   *  timeline for it, depends on nothing that changes: what's on a
   *  prototype is the class's, not state. Recorded as a property, every
   *  method a repeater called (this.render(), this.setProperties(), a
   *  getter's own name) got a timeline and an observer set of its own, on
   *  every object - well over half of all dependencies in a tree of
   *  components (measured: 374,000 recorded reads building 300 list cells,
   *  60% of them methods and getters), each one made and then taken down
   *  again.
   *
   *  Such reads are recorded once per reader per object instead, in one
   *  set (see recordDependencyOnPrototype). All the object can do to them
   *  is shadow a prototype member with a value of its own - written, or
   *  defined - and that tells every reader in the set (see
   *  shadowPrototypeMember()): more than need to know, but that's rare. A
   *  getter's own reads are recorded as they're made, as before.
   *
   ***************************************************************/

  function isPrototypeMember(handler, target, key) {
    return typeof(handler.timelines[key]) === 'undefined'
      && !Object.prototype.hasOwnProperty.call(target, key)
      && key in target;
  }

  // `write()` gives the object `descriptor` of its own by `key`: if that
  // hides a prototype member, whoever read the member is told - once it's
  // written, since being told may run them at once. Not for the very value
  // the member has: what they read is what they'd read now. (A rebuild
  // merges what it built into the established object by every enumerable
  // key, inherited ones included - see mergeInto() - and so writes a
  // view()'s methods onto it, unchanged.)
  function shadowPrototypeMember(handler, key, descriptor, write) {
    let shadows = handler.prototypeObservers !== null && isPrototypeMember(handler, handler.target, key);
    if (shadows && "value" in descriptor) {
      const inherited = inheritedDescriptor(handler.target, key);
      if (inherited && "value" in inherited && inherited.value === descriptor.value) shadows = false;
    }
    const result = write();
    if (shadows) invalidatePrototypeObservers(handler, key);
    return result;
  }

  function inheritedDescriptor(target, key) {
    for (let scan = Object.getPrototypeOf(target); scan !== null; scan = Object.getPrototypeOf(scan)) {
      const descriptor = Object.getOwnPropertyDescriptor(scan, key);
      if (typeof(descriptor) !== 'undefined') return descriptor;
    }
    return undefined;
  }

  function getHandlerObject(target, key) {
    if (key === objectMetaProperty) {
      return this.meta;
    } else if (key === objectTimelinesProperty) {
      return this.timelines;
    } else if (this.meta.rebuildTwin !== null) {
      let twinHandler = this.meta.rebuildTwin[objectMetaProperty].handler;
      let result = twinHandler.get.apply(twinHandler, [twinHandler.target, key]);
      return result;
    }

    if (onReadGlobal && !onReadGlobal(this, target, key)) { //Used for ensureInitialized, registerActivity & canRead
      return cannotReadPropertyValue;
    }

    const time = readTimeOf(this);
    const writer = writerOf(this);
    if (state.inActiveRecording) {
      if (recordDependencyOnPrototype !== null && isPrototypeMember(this, target, key)) {
        recordDependencyOnPrototype(state.context, this);
      } else {
        recordDependencyOnProperty(state.context, this, key, time, writer);
      }
    }

    // A getter, on the object or its prototypes, is called. Not looked for
    // above a data property of the object's own - that hides whatever its
    // prototypes have by the name - which saves a look at every prototype
    // on nearly every read (a component has four or five).
    const own = Object.getOwnPropertyDescriptor(target, key);
    if (typeof(own) === 'undefined' || !("value" in own)) {
      let scan = target;
      while ( scan !== null && typeof(scan) !== 'undefined' ) {
        let descriptor = Object.getOwnPropertyDescriptor(scan, key);
        if (typeof(descriptor) !== 'undefined' &&
            typeof(descriptor.get) !== 'undefined') {
          return descriptor.get.call(this.meta.proxy);
        }
        scan = Object.getPrototypeOf( scan );
      }
    }

    // Still on the target - see "Lazy timelines".
    const timeline = this.timelines[key];
    if (typeof(timeline) === 'undefined') return target[key];

    const writing = seekWriting(timeline, time, writer);
    // See hasTimelineValue() on hasNextValue.
    if (writing.hasNextValue) {
      if (writing.nextSet) return writing.nextValue;
    } else if (writing.set) {
      return writing.value;
    }
    return valueLeftOnTarget(target, key);
  }

  function setHandlerObject(target, key, value) {
    if (key === objectMetaProperty) throw new Error("Cannot set the dedicated meta property '" + objectMetaProperty + "'");
    if (key === objectTimelinesProperty) throw new Error("Cannot set the dedicated timelines property '" + objectTimelinesProperty + "'");

    if (this.meta.rebuildTwin !== null) {
      let twinHandler = this.meta.rebuildTwin[objectMetaProperty].handler;
      return twinHandler.set.apply(twinHandler, [twinHandler.target, key, value]);
    }

    // State properties (see declareState()) may only be written outside
    // any repeater - from an event handler, or at initial time via
    // accessInitialValues(), which nulls state.context and so passes here.
    if (this.meta.stateProperties && this.meta.stateProperties.has(key) && state.inRepeater !== null) {
      throw new Error(
        "Cannot write state property '" + key + "' from inside a repeater. " +
        "State is written at initialization (declareState/initialState), from an event handler outside any repeater, " +
        "or deliberately at initial time via accessInitialValues()/setState()."
      );
    }

    // Given properties (see declareGiven()) are given, not assigned.
    if (this.meta.givenProperties && state.inRepeater === null && this.meta.givenProperties.has(key)) {
      this.meta.onGivenWrite(key);
    }

    if (onWriteGlobal && !onWriteGlobal(this, target, key)) {
      return;
    }

    // Respect real setters (and reject writes to getter-only properties),
    // mirroring the getter lookup in getHandlerObject.
    let scan = target;
    while ( scan !== null && typeof(scan) !== 'undefined' ) {
      let descriptor = Object.getOwnPropertyDescriptor(scan, key);
      if (typeof(descriptor) !== 'undefined' && typeof(descriptor.set) === 'function') {
        descriptor.set.call(this.meta.proxy, value);
        return true;
      }
      if (typeof(descriptor) !== 'undefined' && typeof(descriptor.get) !== 'undefined') {
        return false; // Getter without setter.
      }
      scan = Object.getPrototypeOf( scan );
    }

    if (this.prototypeObservers !== null) return shadowPrototypeMember(this, key, { value }, () => writeProperty(this, key, value, true));
    return writeProperty(this, key, value, true);
  }

  // A write of `key` at the current time and writer - setting it to
  // `value`, or (isSet false) deleting it: a writing of its own either
  // way, so a delete from inside a repeater is seen only by what comes
  // after it, and undone when it reruns or is retracted, just like a set.
  function writeProperty(handler, key, value, isSet) {
    const time = writeTimeOf(handler);
    const writer = writerOf(handler);

    // A write at the baseline to a property without a timeline - nothing
    // has read it from a repeater, and nothing but the baseline has
    // written it: it stays on the target (see "Lazy timelines"). Anything
    // out of the ordinary - a function value, a key the target has as a
    // method or inherits - gets a timeline, below.
    if (isSet && writer === null && time === 0
        && typeof(handler.elements) === 'undefined'
        && typeof(handler.timelines[key]) === 'undefined'
        && typeof(key) === 'string' && typeof(value) !== 'function') {
      const target = handler.target;
      const descriptor = lazyValueDescriptor(target, key);
      if (typeof(descriptor) !== 'undefined') {
        const previousValue = descriptor.value;
        if (sameAsPrevious(previousValue, value)) return true;
        target[key] = value;
        emitSetEvent(handler, key, value, previousValue);
        return true;
      } else if (!(key in target)) {
        target[key] = value;
        invalidateEnumerateObservers(handler, key, time, writer);
        emitSetEvent(handler, key, value, undefined);
        return true;
      }
    }

    const timeline = getOrCreateTimeline(handler, key);
    const context = writingContextOf(handler);

    // Did this exact partial already write this exact timeline earlier in
    // this same run (a plain repeated write, no child boundary in
    // between - "only the last one counts")? Reuse whatever it already
    // resolved to, rather than re-consulting either reconciliation
    // source below - those each only ever get consulted once per (this
    // repeater, this timeline, this occurrence) per run.
    let writing = context && context.writings ? context.writings.get(timeline) : undefined;
    // Whether `writing` was spliced into the timeline at a brand-new
    // position by *this very call* (as opposed to an ordinary rewrite of
    // an already-existing writing at the same position) - see
    // migrateOvertakenObserversFor()'s own comment for why that matters:
    // only a genuinely fresh splice can possibly overtake an existing
    // reader of whatever writing used to be its immediate predecessor.
    let justInserted = false;
    // Set when a stale writing existed for this (repeater, timeline)
    // occurrence but couldn't safely be reused (see the staleQueue branch
    // below) - resolved once the fresh writing this call falls through to
    // creating has its own final value, via retireWritingOnto().
    let retiredWriting = null;

    if (typeof(writing) === 'undefined') {
      const repeater = writer !== null ? writer.repeater : null;
      const staleQueue = repeater !== null && repeater.staleWritings !== null
        ? repeater.staleWritings.get(timeline)
        : undefined;
      if (staleQueue && staleQueue.length > 0) {
        // Reconciling against this exact repeater's own prior writing for
        // this exact property (see repeater.dispose()) - by timeline
        // identity, not position, so this still works even when this
        // repeater's own structure changed enough since last run to break
        // positional reconciliation (see docs/plan-partial-repeaters.md).
        // A queue, not a single writing, because this same repeater can
        // write the very same property more than once in one run, from
        // different partials (the padding/spaceLeft "before"/"between"/
        // "after" pattern) - each occurrence must reconcile against its
        // own corresponding occurrence from last run, consumed in the
        // same order both times (see repeater.dispose()'s own comment).
        const candidate = staleQueue.shift();
        if (staleQueue.length === 0) repeater.staleWritings.delete(timeline);
        if (staleWritingNeedsRetirement(candidate, writer)) {
          // Reuse would mutate this exact object's `.value` in place, and
          // that mutation must decide - immediately, unconditionally - to
          // notify its current observers if the value differs (see
          // finalizeTouchedStaleWritings). That's fine for an observer
          // staleWritingNeedsRetirement() judged eager-eligible (an
          // invalidator, or a same-time legacy dependent from an entirely
          // different chain - see entryNeedsDeferredTreatment), but never
          // for a genuine same-tree (partial-type) observer, which needs
          // the same flagged, deferred-until-the-wavefront-arrives
          // treatment migrateOvertakenObserversFor already gives a
          // dependency overtaken by a closer writing. So: don't reuse this
          // occurrence at all. Abandon it outright - its own `.value`
          // stays frozen exactly as it is, a safe, stable reference for
          // whichever of its observers must defer their own comparison -
          // and fall straight through to an ordinary fresh insertion
          // below, as if this repeater had never written this property
          // before. retireWritingOnto() (called once the fresh writing's
          // own value is known) settles its former observers exactly like
          // any other retired writing's.
          retiredWriting = candidate;
        } else {
          writing = candidate;
          // Finalized (compared, reused-or-notified) the moment *this*
          // partial closes, not deferred to the whole repeater's run -
          // see createPartial()'s own comment on touchedStaleWritings for
          // why.
          if (context.touchedStaleWritings === null) context.touchedStaleWritings = [];
          context.touchedStaleWritings.push(writing);
        }
      }
      if (typeof(writing) === 'undefined') {
        writing = findExactWriting(timeline, time, writer);
        if (writing === null) {
          writing = insertNewWriting(timeline, time, writer);
          justInserted = true;
        }
      }
    }

    if (writing.stale) {
      // Still mid-reconciliation for this repeater's current run -
      // deliberately *not* compared against the old value or notified yet,
      // only buffered into nextValue. A property this repeater sets,
      // unsets, and sets again within one run must settle once, when the
      // whole run finishes (see finalizeStaleWritings()), against the real
      // before/after - not once per intermediate write. The writer/
      // position *do* need to move now, though, on every touch - not
      // deferred - so any later same-run read (of this exact writing,
      // whether by this repeater itself or a child reading what it just
      // established) resolves correctly via ordinary position comparison.
      // migrateOvertakenObserversFor() is *not* called here, deliberately
      // - see finalizeTouchedStaleWritings()'s own comment on why it has
      // to wait until this writing's own before/after is settled first.
      writing.hasNextValue = true;
      writing.nextSet = isSet;
      writing.nextValue = isSet ? value : undefined;
      writing.writer = writer;
      relinkWriting(writing);
      if (context && context.writings) {
        context.writings.set(timeline, writing);
      }
      return true;
    }

    const wasSet = writing.set;
    const previousValue = writing.value;

    // If same value as already set - or already absent, for a delete -
    // nothing observable changed.
    if (isSet && wasSet && sameAsPrevious(previousValue, value)) {
      return true;
    } // TODO: It would be even safer if we write protected non observable data structures that are assigned, if we are using mode: useNonObservablesAsValues
    if (!isSet && !wasSet && !justInserted && retiredWriting === null) {
      return true;
    }

    writing.value = isSet ? value : undefined;
    writing.set = isSet;

    if (context && context.writings) {
      context.writings.set(timeline, writing);
    }

    if (isSet || wasSet) invalidateWritingObservers(writing, handler.proxy, key);
    // Deliberately after invalidateWritingObservers, not before: a brand
    // new writing always fires its own (pre-migration, empty) observers
    // unconditionally on this first write, regardless of value - if a
    // migrated reader were already sitting in there when that ran, it
    // would get invalidated for free even when its actual value didn't
    // change, defeating the whole point of migrateOvertakenObserversFor's
    // own value comparison. Migrating afterward keeps that decision
    // entirely independent of "is this writing's very first notification."
    if (justInserted) migrateOvertakenObserversFor(writing);
    // Same reasoning, for a stale writing this run couldn't safely reuse
    // (see the staleQueue branch above) - `writing` is always freshly
    // inserted whenever `retiredWriting` is set, so this always runs
    // alongside the migration above, against a different (and possibly
    // entirely absent) predecessor.
    if (retiredWriting !== null) retireWritingOnto(retiredWriting, writing);
    // Whether the key is there changed - or, for a writing new at this
    // position, may have, from what the one before it said.
    if (isSet ? !wasSet : (wasSet || justInserted)) invalidateEnumerateObservers(handler, key, time, writer);

    if (isSet) emitSetEvent(handler, key, value, previousValue);
    else emitDeleteEvent(handler, key, previousValue);

    return true;
  }

  function deletePropertyHandlerObject(target, key) {
    if (this.meta.rebuildTwin !== null) {
      let twinHandler = this.meta.rebuildTwin[objectMetaProperty].handler;
      twinHandler.deleteProperty.apply(
        twinHandler, [twinHandler.target, key]);
      return true;
    }

    if (onWriteGlobal && !onWriteGlobal(this, target, key)) {
      return;
    }

    const time = writeTimeOf(this);
    const writer = writerOf(this);

    // From inside a repeater: a writing of its own, at its own position -
    // never an unset of whatever earlier writing it would read.
    if (writer !== null) {
      if (!hasObjectValue(this, key, time, writer)) return true;
      return writeProperty(this, key, undefined, false);
    }

    const timelineHasValue = hasTimelineValue(this, key, time, writer);

    if (!timelineHasValue) {
      // Nothing to delete - or only the place of a value that moved to
      // the timeline (see "Lazy timelines"), which has none here.
      if (!(key in target)) return true;
      if (typeof(this.timelines[key]) !== 'undefined' && isMovedToTimeline(target, key)) return true;
    }

    let previousValue;
    if (timelineHasValue) {
      const writing = getOrCreateTimelineWriting(this, key, time, writer);
      previousValue = writing.value;
      writing.value = undefined;
      writing.set = false;
    } else {
      previousValue = target[key];
      delete target[key];
    }

    invalidatePropertyObservers(this, key, time, writer);
    invalidateEnumerateObservers(this, key, time, writer);
    emitDeleteEvent(this, key, previousValue);

    return true;
  }

  function ownKeysHandlerObject(target, key) { // Not inherited?
    if (this.meta.rebuildTwin !== null) {
      let twinHandler = this.meta.rebuildTwin[objectMetaProperty].handler;
      return twinHandler.ownKeys.apply(
        twinHandler, [twinHandler.target, key]);
    }

    if (onReadGlobal && !onReadGlobal(this, target, key)) { //Used for ensureInitialized, registerActivity & canRead
      return cannotReadPropertyValue;
    }

    const time = readTimeOf(this);
    const writer = writerOf(this);
    if (state.inActiveRecording) recordDependencyOnEnumeration(state.context, this, time, writer);

    return objectKeys(this, time, writer);
  }

  function hasHandlerObject(target, key) {
    if (this.meta.rebuildTwin !== null) {
      let twinHandler = this.meta.rebuildTwin[objectMetaProperty].handler;
      return twinHandler.has.apply(
        twinHandler, [twinHandler.target, key]);
    }

    if (onReadGlobal && !onReadGlobal(this, target, key)) { //Used for ensureInitialized, registerActivity & canRead
      return cannotReadPropertyValue;
    }

    const time = readTimeOf(this);
    const writer = writerOf(this);
    if (state.inActiveRecording) recordDependencyOnEnumeration(state.context, this, time, writer)
    if (typeof(this.timelines[key]) === 'undefined') return key in target;
    if (hasTimelineValue(this, key, time, writer)) return true;
    return isLeftOnTarget(target, key);
  }

  function definePropertyHandlerObject(target, key, descriptor) {
    if (this.meta.rebuildTwin !== null) {
      let twinHandler = this.meta.rebuildTwin[objectMetaProperty].handler;
      return twinHandler.defineProperty.apply(
        twinHandler, [twinHandler.target, key, descriptor]);
    }

    if (onWriteGlobal && !onWriteGlobal(this, target, key)) {
      return;
    }

    // A data property's value is written like any other value - what
    // reads see (its writable/enumerable/configurable flags aren't kept).
    // A function value, like a method in an object literal (see "Lazy
    // timelines"), and a getter or setter, are defined on the target.
    if ("value" in descriptor && typeof(descriptor.value) !== "function") {
      if (this.prototypeObservers !== null) return shadowPrototypeMember(this, key, descriptor, () => writeProperty(this, key, descriptor.value, true));
      return writeProperty(this, key, descriptor.value, true);
    }
    invalidateEnumerateObservers(this, key, writeTimeOf(this), writerOf(this));
    return shadowPrototypeMember(this, key, descriptor, () => Reflect.defineProperty(target, key, descriptor));
  }

  function getOwnPropertyDescriptorHandlerObject(target, key) {
    if (this.meta.rebuildTwin !== null) {
      let twinHandler = this.meta.rebuildTwin[objectMetaProperty].handler;
      return twinHandler.getOwnPropertyDescriptor
        .apply(twinHandler, [twinHandler.target, key]);
    }

    if (onReadGlobal && !onReadGlobal(this, target, key)) { //Used for ensureInitialized, registerActivity & canRead
      return cannotReadPropertyValue;
    }

    const time = readTimeOf(this);
    const writer = writerOf(this);
    if (state.inActiveRecording) recordDependencyOnEnumeration(state.context, this, time, writer)
    const descriptor = Object.getOwnPropertyDescriptor(target, key);
    // Unless the target only holds the key's place - see "Lazy timelines".
    if (typeof(descriptor) !== 'undefined' && descriptor.value !== movedToTimeline) return descriptor;
    if (hasTimelineValue(this, key, time, writer)) {
      return {
        value: readTimelineValue(this, key, time, writer),
        writable: true,
        enumerable: true,
        configurable: true,
      };
    }
    return undefined;
  }


  /***************************************************************
   *
   *  Create
   *
   ***************************************************************/

  // The write handlers, each write a transaction of its own when made at
  // rest - see inOwnTransaction().
  const setHandlerObjectInOwnTransaction = inOwnTransaction(setHandlerObject);
  const deletePropertyHandlerObjectInOwnTransaction = inOwnTransaction(deletePropertyHandlerObject);
  const definePropertyHandlerObjectInOwnTransaction = inOwnTransaction(definePropertyHandlerObject);
  const setHandlerArrayInOwnTransaction = inOwnTransaction(setHandlerArray);
  const deletePropertyHandlerArrayInOwnTransaction = inOwnTransaction(deletePropertyHandlerArray);
  const definePropertyHandlerArrayInOwnTransaction = inOwnTransaction(definePropertyHandlerArray);

  function isObservable(entity) {
    return entity !== null && typeof(entity) === "object" && typeof(entity[objectMetaProperty]) === "object" && entity[objectMetaProperty].world === world; 
  }


  /***************************************************************
   *
   *  Timeless and temporal objects
   *
   *  observable() creates a timeless object: it has one value per
   *  property, whoever writes it and whenever - a write from inside a
   *  repeater is seen by every reader, before it or after, and stays
   *  when the repeater reruns or is retracted. What an application's
   *  models, a component and its context are: read and written across
   *  pipelines, never along one.
   *
   *  temporal() creates a temporal signal: a write from inside a repeater
   *  is a writing of its own at that repeater's position, seen only by
   *  what comes after it, replaced when the repeater reruns and gone when
   *  it is retracted. What a pipeline threads its state through as it
   *  goes along - a render target, a sequence of pages being laid out.
   *
   *  A timeless object is a temporal one accessed from outside any
   *  repeater, always (see writeTimeOf() and the like): it never has
   *  more than a baseline writing per property - and, its data being kept
   *  on its target until a repeater reads it (see "Lazy timelines"), often
   *  not even that.
   *
   ***************************************************************/

  function observable(target, buildId) {
    return createObservable(target, buildId, true);
  }

  function temporal(target, buildId) {
    return createObservable(target, buildId, false);
  }

  function isTemporal(entity) {
    return isObservable(entity) && !entity[objectMetaProperty].handler.timeless;
  }

  function createObservable(target, buildId, timeless) { // created target
    if (typeof(target) === 'undefined') {
      target = {};
    }
    if (typeof(target) !== "object") return target;
    if (typeof(buildId) === 'undefined') {
      buildId = null;
    }
    if (isObservable(target)) {
      throw new Error("Cannot observe an already observed object!");
    }

    let handler;
    if (target instanceof Array) {
      handler = {
        // Its other (non-index) properties - see "Array Handlers".
        timelines : Object.create(null),
        // Set right below - see createElementsTimeline().
        elements : null,
        // The elements timeline's version the target last mirrored - see
        // syncArrayMirror().
        mirrorVersion : 0,
        // getPrototypeOf: function () {},
        // setPrototypeOf: function () {},
        // isExtensible: function () {},
        // preventExtensions: function () {},
        // apply: function () {},
        // construct: function () {},
        get: getHandlerArray,
        set: setHandlerArrayInOwnTransaction,
        deleteProperty: deletePropertyHandlerArrayInOwnTransaction,
        ownKeys: ownKeysHandlerArray,
        has: hasHandlerArray,
        defineProperty: definePropertyHandlerArrayInOwnTransaction,
        getOwnPropertyDescriptor: getOwnPropertyDescriptorHandlerArray
      };
    } else {
      handler = {
        // Object.create(null), not {} - this is used as a map from
        // property key to timeline (see hasTimelineValue/getOrCreateTimeline),
        // checked via `typeof timelines[key] === 'undefined'`. A plain {}
        // has its own prototype chain, so a key that collides with one of
        // Object.prototype's own member names ("toString", "valueOf",
        // "hasOwnProperty", "constructor", ...) resolves to *that*
        // built-in function instead of undefined - hasTimelineValue's own
        // check never catches it, and whatever called seekWriting with it
        // crashes reading .time off a function that obviously has no such
        // property. Never triggered before a real, user-defined
        // toString() existed on any observable's own prototype (see
        // cascade.component's Component.toString()) for anyone to ever
        // actually read - this file's own timelines lookup was already
        // this fragile, just never exercised.
        timelines : Object.create(null),
        // getPrototypeOf: function () {},
        // setPrototypeOf: function () {},
        // isExtensible: function () {},
        // preventExtensions: function () {},
        // apply: function () {},
        // construct: function () {},
        get: getHandlerObject,
        set: setHandlerObjectInOwnTransaction,
        deleteProperty: deletePropertyHandlerObjectInOwnTransaction,
        ownKeys: ownKeysHandlerObject,
        has: hasHandlerObject,
        defineProperty: definePropertyHandlerObjectInOwnTransaction,
        getOwnPropertyDescriptor: getOwnPropertyDescriptorHandlerObject
      };
    }

    let proxy = new Proxy(target, handler);

    handler.target = target;
    handler.proxy = proxy;
    handler.timeless = timeless;
    // Who read a member of its prototypes - see "Prototype members".
    handler.prototypeObservers = null;

    handler.meta = {
      world: world,
      id: "not yet", // Wait for rebuild analysis
      buildId : buildId,
      rebuildTwin : null,
      target: target,
      handler : handler,
      proxy : proxy,

      // Here to avoid prevent events being sent to objects being rebuilt.
      isRebuildTwin: false,
    };

    if (target instanceof Array) {
      handler.elements = createElementsTimeline(handler, target);
      moveArrayPropertiesIntoTimelines(handler, target);
    }
    // An object's data stays on its target for now - see "Lazy timelines".

    if (state.inRepeater !== null) {
      const repeater = state.inRepeater;
      if (buildId !== null) {
        if (!repeater.newBuildIdObjectMap) repeater.newBuildIdObjectMap = {};
        // One object per key and run: a second one with the same key would
        // silently take the first one's place - its identity (and, on a
        // rebuild, what was merged into it) lost.
        if (typeof(repeater.newBuildIdObjectMap[buildId]) !== 'undefined') {
          const error = new Error("Duplicate key \"" + buildId + "\" in one build"
            + (repeater.description ? " (" + repeater.description + ")" : "")
            + " (a " + (target.constructor ? target.constructor.name : "object") + "): keys must be unique across"
            + " everything one build constructs, not just among siblings.");
          // For whoever constructs objects with keys to tell it in its own
          // terms (cascade.component does).
          error.duplicateKey = buildId;
          error.firstWithKey = repeater.newBuildIdObjectMap[buildId];
          throw error;
        }
        if (repeater.buildIdObjectMap
          && typeof(repeater.buildIdObjectMap[buildId]) !== 'undefined'
          // Same build id but a different kind of object (a theme swap
          // turning key "save" from one button class into another, say):
          // not the same thing rebuilt, but a replacement. Merging the new
          // object's properties into the established one would keep the old
          // class - its old methods and behavior - under new data, so it is
          // created fresh instead, and the established one is disposed (see
          // finishRebuilding()'s dispose pass).
          && Object.getPrototypeOf(repeater.buildIdObjectMap[buildId][objectMetaProperty].target) === Object.getPrototypeOf(target)
          ) {

          // Build identity previously created
          handler.meta.isRebuildTwin = true;
          let establishedObject = repeater.buildIdObjectMap[buildId];
          establishedObject[objectMetaProperty].rebuildTwin = proxy;
          if (repeater.options.rebuildShapeAnalysis) handler.meta.establishedOriginal = establishedObject;
          
          handler.meta.id = "temp-" + state.nextTempObjectId++;
          repeater.newBuildIdObjectMap[buildId] = establishedObject;
          proxy = establishedObject;
          handler = proxy[objectMetaProperty].handler;
          emitReCreationEvent(establishedObject[objectMetaProperty].handler);
        } else {
          // Create a new one with build identity
          handler.meta.id = state.nextObjectId++;
          handler.meta.pendingOnEstablishCall = true; 
          repeater.newBuildIdObjectMap[buildId] = proxy;

          emitCreationEvent(handler);
        }
        if (repeater.options.rebuildShapeAnalysis) {
          if (!repeater.newIdObjectShapeMap) repeater.newIdObjectShapeMap = {};
          repeater.newIdObjectShapeMap[handler.meta.id] = proxy
        }
      } else if (repeater.options.rebuildShapeAnalysis){
        // No build identity but with shape analysis turned on. Could be a creation or recreation, so we have to postpone any event! 
        handler.meta.id = state.nextObjectId++;
        handler.meta.pendingCreationEvent = true; // We will remove this if we find a match!
        handler.meta.pendingOnEstablishCall = true; // We will remove this if we find a match! 
        if (!repeater.newIdObjectShapeMap) repeater.newIdObjectShapeMap = {};
        repeater.newIdObjectShapeMap[handler.meta.id] = proxy
      } else {
        // No build identity and no shape analysis! As a normal creation! 
        handler.meta.id = state.nextObjectId++;
        emitCreationEvent(handler);  
      }
    } else {
      handler.meta.id = state.nextObjectId++;
      emitCreationEvent(handler);
    }
    return proxy;
  }

  function deeplyObservable(object, copy) {
    if (isObservable(object)) return object; 
    if (typeof(object) !== "object" || object === null) return object;
    let target; 
    if (copy) {
      const objectCopy = object instanceof Array ? [] : {};
      for (let property in object) {
        objectCopy[property] = deeplyObservable(object[property], copy);
      }
      target = objectCopy; 
    } else {
      target = object; 
      for (let property in object) {
        target[property] = deeplyObservable(target[property], copy);
      }
    }
    return observable(target);
  }
  


  /**********************************
   *
   *  Emit events & onChange
   *
   **********************************/

  function emitSpliceEvent(handler, index, removed, added) {
    if (emitEvents) {
      emitEvent(handler, {type: 'splice', index, removed, added});
    }
  }

  function emitSpliceReplaceEvent(handler, key, value, previousValue) {
    if (emitEvents) {
      emitEvent(handler, {
        type: 'splice',
        index: key,
        removed: [previousValue],
        added: [value] });
    }
  }

  function emitSetEvent(handler, key, value, previousValue) {
    if (emitEvents) {
      emitEvent(handler, {
        type: 'set',
        property: key,
        newValue: value,
        oldValue: previousValue});
    }
  }

  function emitDeleteEvent(handler, key, previousValue) {
    if (emitEvents) {
      emitEvent(handler, {
        type: 'delete',
        property: key,
        deletedValue: previousValue});
    }
  }

  function emitReCreationEvent(handler) {
    if (emitEvents) {
      emitEvent(handler, {type: 'reCreate'})
    }
  }

  function emitCreationEvent(handler) {
    if (emitEvents) {
      emitEvent(handler, {type: 'create'})
    }
  }
  
  function emitDisposeEvent(handler) {
    if (emitEvents) {
      emitEvent(handler, {type: 'dispose'})
    }
  }

  function emitEvent(handler, event) {
    event.object = handler.meta.proxy;
    event.objectId = handler.meta.id;

    if (!emitReBuildEvents && handler.meta.isRebuildTwin) {
      return;
    }

    // See "Transaction ends". A change of data: making an object is none -
    // it is a change once something refers to it.
    if (event.type === "set" || event.type === "delete" || event.type === "splice") state.changedInTransaction = true;

    if (onEventGlobal) {
      onEventGlobal(event);
    }

    if (sendEventsToObjects && typeof(handler.target.onChange) === 'function') { // Consider. Put on queue and fire on end of reaction? onReactionEnd onTransactionEnd
      handler.proxy.onChange(event);
    }
  }


  /**********************************
   *
   *   Reactive observers
   *
   **********************************/

  function proceedWithPostponedInvalidations() {
    if (state.postponeInvalidation == 0) {
      state.postponeRefreshRepeaters++;
      // An invalidation action that throws leaves the rest queued (the next
      // one is already the head of the list) for the next time round - and
      // refreshing possible again.
      try {
        while (state.nextObserverToInvalidate !== null) {
          let observer = state.nextObserverToInvalidate;
          state.nextObserverToInvalidate = null;
          const nextToNotify = observer.nextToNotify;
          if (nextToNotify) {
            observer.nextToNotify = null;
            state.nextObserverToInvalidate = nextToNotify;
          } else {
            state.lastObserverToInvalidate = null;
          }
          observer.invalidateAction();
        }
      } finally {
        state.postponeRefreshRepeaters--;
      }
      refreshAllDirtyRepeaters();
    }
  }

  function invalidateObserver(observer, proxy, key) {
    // A read by a repeater that is running right now: see
    // invalidateRepeater() - never disposed mid-run; a read of its previous
    // run it hasn't reached yet is superseded, a read of this run gets it
    // rerun right after. Asked by isRecording, not by finding the observer
    // on the stack of running contexts (below, Flow's original guard, for
    // everything else): that walk misses a write at initial time (no
    // context at all), a previous run's partial (not on the stack, though
    // its repeater runs) - and for a read this run already made, it
    // dropped a real change silently.
    if (observer.type === "partial" && observer.repeater.isRecording) {
      invalidateRepeater(observer.repeater, observer);
      return;
    }
    let observerActive = false
    let scannedContext = state.context;
    while(scannedContext) {
      if (scannedContext === observer) {
        observerActive = true;
        break;
      }
      scannedContext = scannedContext.parent;
    }

    if (!observerActive) {
      observer.invalidatedInContext = state.context;
      observer.invalidatedByKey = key;
      observer.invalidatedByObject = proxy;
      observer.dispose(); // Cannot be any more dirty than it already is!

      if (state.postponeInvalidation > 0) {
        if (state.lastObserverToInvalidate !== null) {
          state.lastObserverToInvalidate.nextToNotify = observer;
        } else {
          state.nextObserverToInvalidate = observer;
        }
        state.lastObserverToInvalidate = observer;
      } else {
        observer.invalidateAction(key);
      }
    }
  }


  /**********************************
   *
   *  invalidateOnChange.
   *
   **********************************/

  function defaultCreateInvalidator(description, doAfterChange) {
    return {
      isRecording: true,    
      type: 'invalidator',
      id: state.observerId++,
      description: description,
      sources : [],
      nextToNotify: null,
      invalidateAction: doAfterChange,
      isRemoved: false,
      // For good - whether disposed by hand or by its one invalidation
      // (see invalidateObserver()): a record() made later (a late async
      // continuation, say) runs its action without recording, instead of
      // subscribing a disposed invalidator again.
      dispose : function() {
        this.isRemoved = true;
        removeAllSources(this);
      },
      record : function( action ){
        if( state.context == this || this.isRemoved ) return action();
        const activeContext = enterContext(this);
        try {
          return action();
        } finally {
          leaveContext( activeContext );
        }
      },
      returnValue: null,
      causalityString() {
        return "<invalidator>" + this.invalidateAction
      }
    }
  }


  function invalidateOnChange() {
    // description(optional), doFirst, doAfterChange. doAfterChange
    // cannot modify model, if needed, use a repeater instead.
    // (for guaranteed consistency)

    // Arguments
    let doFirst;
    let doAfterChange;
    let description = null;
    if (arguments.length > 2) {
      description   = arguments[0];
      doFirst       = arguments[1];
      doAfterChange = arguments[2];
    } else {
      if (requireInvalidatorName) throw new Error("Missing description for 'invalidateOnChange'")
      doFirst       = arguments[0];
      doAfterChange = arguments[1];
    }

    // Recorder context
    const invalidator = createInvalidator(description, doAfterChange)
    enterContext(invalidator);
    try {
      invalidator.returnValue = doFirst( invalidator );
    } finally {
      leaveContext(invalidator);
    }

    return invalidator;
  }



  /**********************************
   *
   *   Repetition
   *
   **********************************/


  // Every repeater's actual reads/writes are always registered one level
  // down, on a "partial" - never directly on the repeater. A repeater's
  // execution is sliced into one partial per child-attachment point:
  // creating or relinking a child closes the current partial and opens a
  // fresh one, so each partial owns exactly the reads/writes made between
  // one child boundary and the next. With no children created, there's
  // just the one partial. See docs/plan-partial-repeaters.md.
  //
  // A partial can never usefully run on its own - the repeater's code has
  // to execute in one go - so invalidating a partial (something it read
  // changed) delegates straight to invalidating its owning repeater.
  function createPartial(repeater) {
    return {
      type: "partial",
      id: state.observerId++,
      description: repeater.description,
      repeater: repeater,
      sources: [],
      // Writings this partial itself produced, last run - see
      // repeater.dispose() (which collects these, across all of a
      // repeater's own partials, into the repeater-level staleWritings
      // map) and finalizeStaleWritings().
      writings: new Map(),
      // Stale writings (see repeater.dispose()/finalizeStaleWritings())
      // this specific partial has claimed and buffered a nextValue for so
      // far - finalized (compared, reused-or-notified) the moment *this*
      // partial closes (see attachToCurrentParent()/refresh()), not
      // deferred until the whole repeater's run finishes. That scoping
      // matters: a repeater's later partial's own reads (or an entirely
      // different repeater's, interleaved via the dirty queue) may depend
      // on what an *earlier* partial of this same repeater just wrote,
      // and need to see that notification in real time, in the same
      // relative order the old writes themselves happened in - not have
      // it batched up behind everything the rest of this run's later
      // partials also happen to touch.
      touchedStaleWritings: null,
      // Array writings this partial wrote - their readers settled when it
      // closes, all its operations at once (see mutateArray()/
      // settleTouchedArrayWritings()).
      touchedArrayWritings: null,
      // Sibling pointers within the owning repeater's children/
      // pendingChildren list (partials and real child repeaters share one
      // list) - see createChildList()/attachToCurrentParent() below.
      nextSibling: null,
      previousSibling: null,
      pendingNumber: 0, // see numberPendingChildren()
      // This partial's position in its root repeater's partial chain (see
      // "Time as tree position" above) - orderNumber compares in O(1);
      // orderNext/orderPrevious are this chain's own linked-list pointers,
      // distinct from nextSibling/previousSibling above (which are purely
      // structural, per-parent creation order, used for reconciliation).
      orderNumber: null,
      orderNext: null,
      orderPrevious: null,
      get isRecording() {
        return this.repeater.isRecording;
      },
      time() {
        return this.repeater.time();
      },
      dispose() {
        removeAllSources(this);
      },
      invalidateAction() {
        this.repeater.invalidateAction(this);
      },
      causalityString() {
        return "<partial of> " + this.repeater.causalityString();
      },
    };
  }

  // A repeater's children (real child repeaters, interleaved with the
  // partials that own the reads/writes between them) live in one ordered
  // linked list - see createPartial() above.
  function createChildList() {
    return { first: null, last: null };
  }

  // A list is only ever appended to, or unlinked from - never inserted
  // into in the middle - so a node's position number, one more than the
  // last one's when it's appended, stays in order for as long as it's in
  // the list: which of two comes first is a comparison, not a walk (see
  // structuralCompareSiblings()). `childList` says which list it's in.
  function appendToChildList(list, node) {
    node.previousSibling = list.last;
    node.nextSibling = null;
    node.siblingIndex = list.last !== null ? list.last.siblingIndex + 1 : 0;
    node.childList = list;
    if (list.last !== null) {
      list.last.nextSibling = node;
    } else {
      list.first = node;
    }
    list.last = node;
  }

  function unlinkFromChildList(list, node) {
    if (node.previousSibling !== null) {
      node.previousSibling.nextSibling = node.nextSibling;
    } else {
      list.first = node.nextSibling;
    }
    if (node.nextSibling !== null) {
      node.nextSibling.previousSibling = node.previousSibling;
    } else {
      list.last = node.previousSibling;
    }
    node.previousSibling = null;
    node.nextSibling = null;
    node.childList = null;
  }

  // Create a fresh partial for `repeater`'s current position - either the
  // very first one for this run, or the next one after a child boundary -
  // reconciling it against whatever old partial occupies the same position
  // in `repeater.pendingChildren` (the previous run's sequence, still fully
  // intact: nothing about it is touched until the moment its replacement is
  // actually created). Position is tracked simply as "the front of
  // pendingChildren", consumed in order as the fresh run reaches each spot;
  // the moment something doesn't line up, `repeater.reconciling` goes false
  // and every later position in this run just creates fresh, unreconciled
  // partials - finalizeChildren() sweeps up whatever's left once the run
  // finishes, same as it always has.
  function createNextPartial(repeater) {
    const partial = createPartial(repeater);
    let reconciled = false;
    if (repeater.reconciling) {
      const oldPartial = repeater.pendingChildren.first;
      if (oldPartial !== null && oldPartial.type === "partial") {
        unlinkFromChildList(repeater.pendingChildren, oldPartial);
        removeAllSources(oldPartial);
        // Writings reconcile at the *repeater* level now, by timeline
        // identity, not per-partial-slot by position - see
        // repeater.dispose()/finalizeStaleWritings() - so there's no
        // writings hand-off to do here anymore; only the chain slot
        // itself is positional.
        // Same position as last time - inherit its exact chain slot
        // (orderNumber and neighbors) rather than inserting a new one.
        inheritOrderChainNode(repeater.chainHead, partial, oldPartial);
        reconciled = true;
      } else {
        repeater.reconciling = false;
      }
    }
    if (!reconciled) {
      insertPartialIntoChain(repeater.chainHead, partial);
    }
    repeater.rightmostPartial = partial;
    partial.parentRepeater = repeater;
    partial.listMembership = "confirmed";
    repeater.currentPartial = partial;
    appendToChildList(repeater.children, partial);
    return partial;
  }

  // Every writing produced anywhere in `node`'s own subtree, as it stood
  // last run - for a child reattached somewhere else than it was (see
  // retouchSubtreeWritings()). Purely a read. `node` is either a partial
  // (its own writings live directly on it) or a repeater (recurse into its
  // own `.children`, the same mixed partial/repeater list
  // attachToCurrentParent()/createNextPartial() build everywhere else).
  //
  // `includePending`: also what a repeater's previous run left in
  // pendingChildren - for a repeater invalidated (disposed, awaiting its
  // rerun) whose sequence has moved there. Its own partials' writings are
  // unlinked then, but its child repeaters' are still live, where its
  // previous run put them - see retouchSubtreeWritings().
  function collectSubtreeWritings(node, into, includePending) {
    if (node.type === "partial") {
      for (const writing of node.writings.values()) into.push(writing);
    } else {
      const lists = includePending ? [node.children, node.pendingChildren] : [node.children];
      for (const list of lists) {
        let inner = list.first;
        while (inner !== null) {
          collectSubtreeWritings(inner, into, includePending);
          inner = inner.nextSibling;
        }
      }
    }
  }

  // A sibling (`child`) just found reconciling to a different position
  // than last time (see attachToCurrentParent()) may have its own real
  // dependency on something a *moved-away predecessor* - still sitting in
  // pendingChildren, structurally in front of where `child` is needed now
  // - wrote last run (e.g. `child` reads a shared DOMElementTarget's own
  // `lastChild`, last written by whichever sibling actually ran
  // immediately before it). That write was never invalidated or retracted
  // - the predecessor simply moved - but it's no longer structurally
  // reachable from `child`'s new position either, so an ordinary relink
  // (which only reconsiders a dependency when its *value* changes, never
  // when a reader's own position does) would silently leave `child`
  // depending on a stale answer.
  //
  // What's looked for: every writing a skipped `predecessor`'s own
  // subtree produced last run that something inside `child`'s own subtree
  // - `child` itself, or one of its own nested descendants - observes. A
  // build()-composed subtree that never reads anything position-sensitive
  // (most of one, ordinarily) has no such dependency at all and is left
  // completely untouched - only the specific partials that actually
  // depended on the predecessor's own output are ever invalidated, not
  // `child`'s whole subtree wholesale.
  //
  // Deliberately *not* routed through flagRepeaterEntry()/resolveFlaggedRepeater()'s
  // own deferred, re-seek-and-compare-values treatment (what an ordinarily
  // overtaken dependency gets): that machinery's own self-authored-write
  // fallback (seekWriting resolving to entry.writer's *own* later write,
  // then falling back to `.previous` - see resolveFlaggedRepeater()'s own
  // comment) assumes `.previous` (a fixed, timeline-insertion-order
  // pointer) is always still an accurate stand-in for "whichever writer
  // structurally precedes me" - true when only *new* writings are being
  // spliced in, false here, where the predecessor and `child` themselves
  // have been reordered relative to each other without any new writing
  // involved at all: `.previous` still points at the predecessor's old
  // writing regardless, so the value-comparison path silently concludes
  // "nothing changed" even though the dependency is no longer valid at
  // all (confirmed by direct instrumentation - see this file's own git
  // history). What actually matters here isn't "did the value change" (it
  // might not have, and this would still need retracting) - it's "is this
  // writing's own writer still structurally before this reader, now that
  // positions have actually changed" - compareWriterOrder (which already
  // prefers the always-correct structural walk, including its own
  // still-pending-vs-confirmed handling - see structuralCompareSiblings())
  // answers exactly that, directly, with no timeline seeking needed.
  //
  // Must be called only after `child` is itself already fully, structurally
  // confirmed and repositioned (see the call site in attachToCurrentParent()) -
  // otherwise `child` and `predecessor` both still read as "not yet
  // reattached this run", which compareWriterOrder can't tell apart, so it
  // falls back to stale order-numbers that still reflect *last* run's
  // order (confirmed by direct instrumentation - the whole mechanism
  // silently does nothing if called too early).
  //
  // Found from `child`'s side: what its own subtree depends on (each of
  // its partials' sources) is walked once, and each dependency asked
  // whether its writing was made in a moved-away predecessor (see
  // writtenInMovedPredecessor()). An earlier version went the other way -
  // for each predecessor skipped, every writing in its whole subtree, and
  // each one's observers - which walks every skipped subtree again for
  // every child that skips it: reversing a list of N children walked
  // N * N / 2 of them (half a second for 300 children of 60 partials each,
  // and four times that for 600), nearly always to find nothing.
  function flagOverlapWithMovedPredecessors(parentRepeater, child, skippedBefore) {
    for (const { entry, writing } of dependenciesOnMovedPredecessors(parentRepeater, child, skippedBefore)) {
      // Flagged, or gone, by now: invalidating one repeater may rerun
      // others on the spot.
      if (entry.flagged || entry.removed) continue;
      if (compareWriterOrder(writing.writer, entry.writer) < 0) continue; // still genuinely before this reader - no problem
      entry.flagged = true;
      invalidateRepeater(entry.observer.repeater);
    }
  }

  // Every dependency (its `entry`, and the `writing` it's on) anything in
  // `child`'s own subtree has on a writing made in a moved-away
  // predecessor of `child`. The subtree as its lists have it, a pending
  // sequence included: an invalidated repeater's old partials keep their
  // sources until its rerun reaches them, and its child repeaters are
  // untouched.
  function dependenciesOnMovedPredecessors(parentRepeater, child, skippedBefore) {
    const found = [];
    function visit(node) {
      if (node.type === "partial") {
        for (const observerSet of node.sources) {
          // No longer in it: moved to a closer writing (see
          // relocatePropertyObserverEntry), the set still among its sources.
          const entry = observerSet.contents[node.id];
          if (typeof(entry) === 'undefined' || entry.flagged) continue;
          const writing = (observerSet.isRoot ? observerSet : observerSet.parent).writing;
          // A read of a prototype member: no one wrote it.
          if (writing === null) continue;
          if (writtenInMovedPredecessor(writing, parentRepeater, skippedBefore)) found.push({ entry, writing });
        }
      } else {
        for (let inner = node.children.first; inner !== null; inner = inner.nextSibling) visit(inner);
        for (let inner = node.pendingChildren.first; inner !== null; inner = inner.nextSibling) visit(inner);
      }
    }
    visit(child);
    return found;
  }

  // Whether `writing` was made, last run, in a moved-away predecessor of
  // the child that had number `skippedBefore` among `parentRepeater`'s
  // pending children: by a partial that's in one's subtree as it stood
  // (confirmed all the way up to it), or that is one itself - one of
  // parentRepeater's own old partials. O(depth).
  function writtenInMovedPredecessor(writing, parentRepeater, skippedBefore) {
    const writer = writing.writer;
    if (writer === null || writer.type !== "partial" || writer.writings.get(writing.timeline) !== writing) return false;
    let node = writer;
    let parent = writer.repeater;
    while (parent !== parentRepeater) {
      if (node.listMembership !== "confirmed") return false;
      node = parent;
      parent = node.parentRepeater;
      if (!parent) return false;
    }
    return node.listMembership === "pending" && node.pendingNumber < skippedBefore;
  }

  // Number what's pending in `repeater`, in order - so that which of two
  // pending children came first is a comparison (see
  // writtenInMovedPredecessor()). Once per run at most, the first time a
  // child is found out of place: the list only loses members after that,
  // in any order, and the numbers of what's left stay in order. What
  // dispose() adds to it has it numbered again.
  function numberPendingChildren(repeater) {
    let number = 0;
    for (let node = repeater.pendingChildren.first; node !== null; node = node.nextSibling) node.pendingNumber = number++;
    repeater.pendingNumbered = true;
  }

  // The other half of the moved-predecessor problem: `child` just moved
  // *ahead* of some sibling that hasn't been reattached yet this run (a
  // "new predecessor appeared in front of it" - see this file's own git
  // history for the concrete case this was found from, and
  // domElementTarget.js/reorder-fuzz.js for the tests). Every writing `child`'s
  // own subtree produced last run is still exactly where it's always been
  // in its own property timeline - untouched, since nothing here rewrote
  // it - even though `child`'s live structural position (and everything
  // nested inside it) has just changed. An existing reader positioned
  // after `child`, still pointing at whatever it depended on *before*
  // `child` ever moved here, has no way to discover this on its own: the
  // ordinary "a fresh writing overtook my dependency" migration
  // (migrateOvertakenObserversFor) only ever fires as a side effect of an
  // actual write - and a descendant whose own reconciliation against its
  // own immediate parent still "lines up" (the fast path, just above)
  // never writes again this pass, no matter how far its own ancestor
  // moved.
  //
  // Every writing per distinct property within `child`'s own subtree needs
  // this, not just the last one - migrateOvertakenObserversFor only ever
  // checks *one hop* back (`writing.previous`'s own observers), the same
  // way an ordinary write only ever migrates against its own immediate
  // predecessor. An external reader parked several same-value "pass-
  // through" links back (e.g. sitting on a writing three ancestors above
  // where it actually needs to end up) only ever gets relayed forward one
  // hop at a time, exactly the way an ordinary run's chain of individual
  // rewrites would relay it - so every intermediate link in `child`'s own
  // subtree needs its own hop touched, in structural order, or the relay
  // stops wherever the touching does. This is still bounded, just not as
  // tightly as touching only the last one: it costs one relink+migrate
  // per writing `child`'s subtree actually produced on each property, the
  // same order of cost as the walk of `child`'s subtree
  // flagOverlapWithMovedPredecessors above makes - not a new one, just
  // matching output-side work to the input-side walk already being paid
  // for.
  //
  // Re-splicing each one to wherever it now structurally belongs (exactly
  // like movePartialToCurrentPosition does for the order-number chain,
  // just for this one writing's own position in its property timeline)
  // is what makes migrateOvertakenObserversFor's own `.previous` lookup
  // correct afterward - without this, a writing whose neighbor got
  // retired/unlinked out from under it (see retireWritingOnto) can be
  // left pointing at a stale, no-longer-adjacent neighbor, so the
  // overtaking check it triggers would ask the wrong question.
  function retouchSubtreeWritings(child) {
    const writings = [];
    // Including a pending sequence: `child` may have been invalidated
    // before it got here (linkRepeater() resolving its flags, say) - its
    // own writings are unlinked, waiting for its rerun, but its children's
    // are still where its previous run put them, and its rerun relinks
    // those that still line up without touching them again.
    collectSubtreeWritings(child, writings, true);
    const byTimeline = new Map();
    for (const writing of writings) {
      if (!writing.linked) continue; // already retired/replaced by something else this run
      let list = byTimeline.get(writing.timeline);
      if (!list) {
        list = [];
        byTimeline.set(writing.timeline, list);
      }
      list.push(writing);
    }
    for (const list of byTimeline.values()) {
      // Structural (execution) order, earliest first - each one's own
      // migration needs its predecessor already re-spliced correctly, the
      // same dependency an ordinary run's own sequence of writes always
      // has for free.
      list.sort((a, b) => compareWriterOrder(a.writer, b.writer));
      for (const writing of list) {
        relinkWriting(writing);
        migrateOvertakenObserversFor(writing);
      }
    }
  }

  // Shared by repeat() (a brand new child) and linkRepeater() (an existing
  // one): attach `child` (a repeater or, internally, a partial) to whatever
  // repeater is currently executing, then close the current partial and
  // open a fresh one so subsequent code in the parent attributes its
  // reads/writes to a new sub-position after this child. A no-op (besides
  // returning) if there's no enclosing repeater to attach to.
  function attachToCurrentParent(child) {
    const parentContext = state.context;
    if (!parentContext || parentContext.type !== "partial") {
      return;
    }
    const parentRepeater = parentContext.repeater;
    let skippedBefore = null;
    let reconciliationBroke = false;

    if (parentRepeater.reconciling && parentRepeater.pendingChildren.first === child) {
      // Structure still lines up with last time - pure bookkeeping, nothing
      // about the child's own state (sources, writings, its own children)
      // is touched at all.
      unlinkFromChildList(parentRepeater.pendingChildren, child);
    } else {
      reconciliationBroke = true;
      parentRepeater.reconciling = false;
      if (child.parentRepeater === parentRepeater && child.listMembership === "pending") {
        // This exact child existed under this exact parent last run too -
        // just not at the very front of what's left in pendingChildren.
        // Everything still sitting *ahead* of it there is a moved-away
        // predecessor: it didn't show up again where it used to be, either
        // genuinely dropped from the tree, or shifted *later* in this new
        // order (its own turn just hasn't come yet - a shared child used
        // by more than one branch, say). Which of those it is isn't
        // decidable yet, with no lookahead - so it is deliberately left
        // alone here, not retracted (an earlier attempt at exactly that
        // caused a real regression - see this file's own git history: it
        // can't tell "gone" from "coming up again shortly" apart, and
        // retracting the wrong one throws away a live repeater's own
        // dependency tracking). It's still reclaimable later this same
        // run if its own turn does come (the ordinary `listMembership ===
        // "pending"` check this whole branch already relies on), or swept
        // up normally by finalizeChildren() once this parent's whole run
        // finishes, exactly as always.
        //
        // What *does* need handling right now: anything that predecessor's
        // own subtree wrote last run - never invalidated or retracted,
        // since it only moved - is no longer structurally reachable from
        // `child`'s new position, so an ordinary relink (which only
        // reconsiders a dependency when its *value* changes, never when a
        // reader's own position does) would silently leave `child` - or
        // one of its own nested descendants - watching a stale answer.
        // flagOverlapWithMovedPredecessors() finds exactly those readers -
        // but needs `child` itself already fully, structurally reattached
        // and repositioned first (below), not just found here: it asks
        // "is the predecessor's own writer still structurally before this
        // reader", and both `child` and a still-pending predecessor
        // otherwise compare as "equally not yet reattached this run" -
        // undecidable - falling back to stale order-numbers that still
        // reflect *last* run's order, the opposite of what's needed. So
        // this list of predecessors is only *collected* here; the actual
        // check happens after `child`'s own reattachment, further below.
        //
        // Which they are isn't listed, either: what's pending is numbered
        // in order, once (see numberPendingChildren()), and a moved-away
        // predecessor of `child` is whatever is still pending with a lower
        // number than `child` had - `skippedBefore`.
        if (parentRepeater.pendingChildren.first !== child) {
          if (!parentRepeater.pendingNumbered) numberPendingChildren(parentRepeater);
          skippedBefore = child.pendingNumber;
        }
        unlinkFromChildList(parentRepeater.pendingChildren, child);
      }
      // Once reconciliation has broken, this child's own rightmostPartial
      // can no longer be trusted to already reflect "right here, right
      // now" the way it does in the reconciled fast path (there, nothing
      // about the sequence changed, so its old position was still
      // correct) - see movePartialToCurrentPosition()'s own comment for
      // the concrete failure this causes if left uncorrected (a sibling's
      // fresh write can silently become invisible to this child later).
      // Best-effort only for now, not relied on for correctness -
      // compareWriterOrder() prefers the always-correct structural
      // (parent/sibling) comparison when one is available (see its own
      // comment) precisely because a whole reordered subtree can leave
      // this order-number bookkeeping genuinely wrong, not just stale.
      if (child.rightmostPartial) {
        movePartialToCurrentPosition(parentRepeater.chainHead, child.rightmostPartial);
      }
    }
    // Claimed by a different parent than the one it currently belongs to
    // (a child moved between two sibling subtrees - see
    // cascade.component's renderContextTransplant.js): detach it from the
    // old parent's list first. appendToChildList() below only overwrites
    // the node's own sibling pointers, so without this the old parent's
    // list keeps a stale reference - and when the old parent reruns, its
    // finalizeChildren() retracts the child right out from under its new
    // owner. Which parent reruns first is up to the scheduler, so this
    // only bit in one direction of the move.
    const oldParent = child.parentRepeater;
    if (oldParent && oldParent !== parentRepeater && child.listMembership) {
      unlinkFromChildList(child.listMembership === "pending" ? oldParent.pendingChildren : oldParent.children, child);
    }
    child.parentRepeater = parentRepeater;
    child.listMembership = "confirmed";
    if (typeof(child.retracted) !== 'undefined') child.retracted = false;
    appendToChildList(parentRepeater.children, child);
    // Only now - `child` is fully, structurally confirmed and repositioned
    // above, so comparing a moved-away predecessor's own writer against it
    // (compareWriterOrder, inside flagOverlapWithMovedPredecessors) reflects
    // *this* run's real order, not a stale or undecidable one.
    // The reverse direction - see retouchSubtreeWritings's own comment.
    // Scoped to "reconciliation broke for this child at all" (same
    // condition as movePartialToCurrentPosition above), not to whether
    // anything was actually skipped to reach *it* - a child with no
    // skipped predecessors of its own can still be the *cause* of a later
    // sibling needing this (see reorder-fuzz.js's own tests). Must run
    // *before* flagOverlapWithMovedPredecessors below - that call may
    // invalidate `child` itself (a direct dependency on a skipped
    // predecessor), and invalidating disposes it, which resets its own
    // `.children` into `.pendingChildren` for its *own* upcoming
    // reconciliation - collectSubtreeWritings needs `child`'s subtree
    // exactly as it stood last run, still intact via `.children`.
    if (reconciliationBroke) {
      retouchSubtreeWritings(child);
    }
    if (skippedBefore !== null) {
      flagOverlapWithMovedPredecessors(parentRepeater, child, skippedBefore);
    }

    // Whatever comes next in the parent's own sequence belongs immediately
    // after this whole child subtree in chain order - advance the cursor to
    // the child's own rightmost partial (always its last partial overall,
    // regardless of nesting, since a repeater's own final partial is by
    // construction the last thing anywhere in its subtree). Needed even
    // when the child itself didn't just rerun (a clean relink, or one that
    // reran independently earlier via the dirty queue): either way,
    // rightmostPartial (unlike currentPartial) is never nulled out, so it
    // always reflects the child's true current position here.
    parentRepeater.chainHead.executionCursor = child.rightmostPartial;

    // This partial's writes are complete now - any of them reconciled
    // against this repeater's own stale prior writings (see
    // repeater.dispose()) settle here, synchronously, not deferred until
    // the whole repeater's run finishes - see
    // finalizeTouchedStaleWritings()'s own comment for why.
    finalizeTouchedStaleWritings(parentContext);

    leaveContext(parentContext);
    const partial = createNextPartial(parentRepeater);
    enterContext(partial);
  }

  // Anything still in `repeater.pendingChildren` was never reclaimed this
  // run (a partial the parent's code no longer reaches, or a child never
  // re-linked) - genuinely retract it now. A retracted child stays fully
  // intact and re-linkable later (see the docs); it's its own children/
  // pending-children that recurse here, since it isn't running again right
  // now for anything to reconcile against.
  //
  // In two phases, as retractRepeater() below - `retracted`, when given, is
  // that retraction's list of what it took down, and settling it is the
  // caller's; without it, this is a retraction of its own, settled here.
  function finalizeChildren(repeater, retracted = null) {
    const settleHere = retracted === null;
    if (settleHere) retracted = [];
    let node = repeater.pendingChildren.first;
    while (node !== null) {
      const next = node.nextSibling;
      node.previousSibling = null;
      node.nextSibling = null;
      // Fully gone from the tree now, not just unlinked from this list -
      // so a later relink attempt (attachToCurrentParent's `listMembership
      // === "pending"` check) can't mistake it for still being reclaimable
      // from here.
      node.listMembership = null;
      if (node.type === "partial") {
        removeAllSources(node);
        retractPartialChainSlot(node);
      } else {
        // May already be retracted - see retractRepeater() below: a child
        // retracted early, on its own, stays in its parent's confirmed
        // children list until the parent's own next rerun brings it here,
        // where it just needs unlinking (done above), nothing more.
        takeDown(node, retracted);
      }
      node = next;
    }
    repeater.pendingChildren = createChildList();
    if (settleHere) settleRetracted(retracted);
  }

  // Genuinely retract a repeater: it is not running again unless something
  // relinks it (see linkRepeater()/Component.renderOnto()'s wasRetracted
  // path). The normal route here is finalizeChildren() above - a child
  // simply not relinked during its parent's rerun. Exposed on its own
  // because that route can lose a race: the parent's own dispose() at the
  // start of that rerun unlinks all of its prior run's writings, and a
  // child that depended on one of them (a property written into it at
  // construction, say) is thereby invalidated and scheduled *before* the
  // rerun even gets as far as noticing the child is gone. If the child is
  // also being dropped from the tree in this same rerun, finalizeChildren
  // only ever reaches it once whatever renders it next actually reruns -
  // which the sortedQueue can easily get to *after* the child's own stale,
  // already-scheduled rerun. Retracting it here instead, the moment its
  // build identity is known to have vanished (see finishRebuilding()'s
  // dispose-event branch, and Component.onDispose()), is what makes the
  // scheduler's own `if (repeater.retracted) continue` check actually
  // catch it in time. Idempotent - retracting twice is a no-op.
  //
  // The whole tree under it goes together, in two phases: first all of it
  // is taken down - disposed, unsubscribed, marked retracted (takeDown()) -
  // and only then are its writings undone and onRetract() fired
  // (settleRetracted()). Undoing a writing tells its readers, and outside
  // a running pipeline they run right away: one at a time, a repeater in
  // the tree reading what another one, retracted before it, wrote - where
  // the next line goes on a render target, say - would run again against
  // what was there before that writing, with the rest of what it depends
  // on half gone. Taken down first, it's no longer a reader at all; readers
  // outside the tree are still told, as they must be.
  function retractRepeater(node) {
    if (node.retracted) return;
    const retracted = [];
    takeDown(node, retracted);
    settleRetracted(retracted);
  }

  // Retraction's first phase: `node` and everything under it disposed -
  // its partials unsubscribed from what they read - and marked retracted,
  // so nothing of it runs again; collected in `retracted`, children before
  // their parent, for settleRetracted().
  function takeDown(node, retracted) {
    if (node.retracted) return;
    node.dispose();
    finalizeChildren(node, retracted);
    // Pure hygiene, not a correctness requirement - a disposed/
    // retracted repeater found sitting in a sortedQueue is already
    // unconditionally discarded regardless of workStatus (see
    // drainActivePipeline()), but there's no reason to leave a
    // dangling workStatus/flagRecords around on something that will
    // never run again either.
    node.workStatus = null;
    node.flagRecords = null;
    node.retracted = true;
    retracted.push(node);
  }

  // Retraction's second phase, once everything in it is taken down.
  function settleRetracted(retracted) {
    for (const node of retracted) {
      // node itself is never running again to reclaim any of its own
      // staleWritings via a fresh write - what's left there (nothing
      // was ever claimed, since it never reran) is genuinely gone.
      finalizeStaleWritings(node);
      // Fires exactly once per genuine retraction (not on every dispose()
      // - a rerun or a relink never reaches here). For side effects the
      // reactive system doesn't know about (a DOM node parented outside
      // any observable, a subscription, ...) that need cleaning up even
      // though the repeater itself stays alive and re-linkable. If the
      // repeater is later relinked and retracted again, this fires again.
      if (node.options.onRetract) node.options.onRetract(node);
    }
  }

  function defaultCreateRepeater(description, repeaterAction, repeaterNonRecordingAction, options, finishRebuilding) {
    return {
      isRecording: true,  
      type: "repeater",
      id: state.observerId++,
      firstTime: true,
      description: description,
      // The partial currently holding this repeater's reads/writes - see
      // createPartial() above and refresh() below. Nulled by dispose() at
      // the start of every rerun (see there for why).
      currentPartial: null,
      // Same idea, but never nulled - always this repeater's own most
      // recent partial, even mid-dispose/mid-rerun. By construction it's
      // also the rightmost partial in this repeater's *entire* subtree
      // (a repeater's own final partial is always the last thing anywhere
      // below it), so attachToCurrentParent() uses it, unconditionally, to
      // advance the parent's chain cursor past a child it's attaching -
      // whether or not that child actually reran just now.
      rightmostPartial: null,
      // This repeater's own *first* partial of its current/latest run -
      // set fresh every refresh() (see there), never left pointing at a
      // stale object across reruns. The position used for this repeater's
      // own sortedQueue entry (see "Repeater scheduling" below) - has to be the
      // first partial, not rightmostPartial: a child's first partial is
      // always created strictly after its parent's own first partial
      // begins (the parent's own action is what creates the child), so
      // first-partial ordering guarantees a parent's sortedQueue entry always
      // sorts before any of its descendants' - exactly what makes the
      // lazy-pruning discard in drainActivePipeline() correct.
      // rightmostPartial has the opposite property (by construction it's
      // always >= any descendant's), so it would sort a parent *after*
      // its own children - the wrong direction.
      firstPartial: null,
      // Which root repeater's partial chain this repeater's own partials
      // get their orderNumber from - see "Time as tree position" above.
      // Set once, at creation (repeat()), from the parent active at that
      // moment (or a fresh chain if there is none); never reassigned after.
      chainHead: null,
      // This run's confirmed children (real child repeaters interleaved
      // with the partials between them) and, transiently between dispose()
      // and the end of the next refresh(), the previous run's sequence
      // awaiting reconciliation - see attachToCurrentParent()/
      // finalizeChildren() above.
      children: createChildList(),
      pendingChildren: createChildList(),
      // Whether what's in pendingChildren has its pendingNumber - see
      // numberPendingChildren().
      pendingNumbered: false,
      // Sibling pointers within a *parent's* children/pendingChildren list
      // (unused while this repeater is top-level).
      nextSibling: null,
      previousSibling: null,
      // Where it was among its parent's pending children, when they were
      // last numbered - see numberPendingChildren().
      pendingNumber: 0,
      parentRepeater: null,
      listMembership: null, // "confirmed" | "pending" | null (top-level)
      // Retracted: this repeater's writings are gone and it's sitting
      // unclaimed in some parent's pendingChildren, but it's still fully
      // intact and re-linkable. Disposed: gone forever. See
      // docs/plan-partial-repeaters.md.
      retracted: false,
      disposed: false,
      // True from dispose() through the end of the next refresh(): the
      // fresh run's partials/children still line up positionally with
      // pendingChildren's front, so createNextPartial()/
      // attachToCurrentParent() keep reconciling against it. Goes false
      // the moment anything doesn't match, for the rest of that run.
      reconciling: false,
      // This repeater's own writings from its previous run, keyed by
      // timeline (each a FIFO queue, not a single writing - see
      // dispose()'s own comment on why: this same repeater can easily
      // write the very same property more than once in one run, from
      // different partials), from the moment dispose() marks them stale
      // until each is either claimed this run (moved into
      // touchedStaleWritings below) or left here to be genuinely
      // abandoned once this repeater's current run finishes (see
      // finalizeStaleWritings()). Timeline-identity-keyed, not
      // position-keyed - this is what lets a rerun whose own structure
      // changed enough to break positional reconciliation still recognize
      // "I already have a writing for this exact property" instead of
      // always creating a fresh one (and always notifying, even when
      // nothing really changed). Lazily created (most repeaters never
      // write anything of their own). Never shared with another repeater -
      // see finalizeStaleWritings()'s note on why writings can't be reused
      // across repeaters.
      staleWritings: null,
      // Dependencies of this repeater's own (still-live, not-yet-rerun)
      // partials that migrateOvertakenObserversFor found possibly
      // overtaken by a closer writing, but couldn't yet resolve for real -
      // see flagRepeaterEntry()/resolveFlaggedRepeater(). Each entry is
      // {entry, previousWriting}: `entry` is the very same {observer,
      // time, writer, flagged} object still sitting in
      // `previousWriting.observers` (untouched - see
      // migrateOvertakenObserversFor's own comment on why leaving it
      // there is exactly what keeps it covered by previousWriting's own
      // ordinary invalidation in the meantime). Lazily created; null means
      // "nothing pending".
      flagRecords: null,
      // null | 'invalid' | 'flagged' - see "Repeater scheduling" above.
      // 'invalid' always wins over 'flagged' and is never downgraded back
      // (see flagRepeaterEntry()). Cleared (back to null) the moment
      // processRepeater() actually acts on it.
      workStatus: null,
      // Two separate dedup flags, for the two different places a repeater
      // can be waiting in the scheduler - see scheduleWork(). A root
      // repeater (parentRepeater === null) only ever uses inATimeBucket;
      // inSortedQueue stays false for it forever, since a root never enters a
      // sortedQueue (see drainActivePipeline() - it's always checked directly
      // instead, being unconditionally the earliest position in its own
      // pipeline). A nested repeater only ever uses inSortedQueue.
      inSortedQueue: false,
      inATimeBucket: false,
      nextToNotify: null,
      repeaterAction,
      nonRecordedAction: repeaterNonRecordingAction,
      options: options ? options : {},
      finishRebuilding() {
          finishRebuilding(this);
      },
      time() {
        // Every repeater sharing one chainHead executes at exactly the
        // same, single time level - see createChainHead()'s own comment
        // on why. This delegates rather than re-reading this.options.time
        // directly so a nested repeater's own options.time (which should
        // never legitimately differ, but isn't otherwise prevented from
        // being set) can't silently desync it from its pipeline.
        return this.chainHead.time;
      },
      causalityString() {
        const context = this.invalidatedInContext;
        const object = this.invalidatedByObject;
        if (!object) return "Repeater started: " + this.description 
        const key = this.invalidatedByKey; 
        // let objectClassName;
        // withoutRecording(() => {
        //   objectClassName = object.constructor.name;
        // });

        const contextString = (context ? context.description : "outside repeater/invalidator") 
        // const causeString = objectClassName + ":" + (innerMeta(object).buildId ? innerMeta(object).buildId : innerMeta(object).id) + "." + key + " (modified)";
        const causeString = "  " + object.toString() + "." + key + "";
        const effectString = "" + this.description + "";

        return "(" + contextString + ")" + causeString + " --> " +  effectString;
      },
      sourcesString() {
        let result = "";
        if (!this.currentPartial) return result;
        for (let source of this.currentPartial.sources) {
          while (source.parent) source = source.parent;
          result += source.handler.proxy.toString() + "." + source.key + "\n";
        }
        return result;
      },
      restart() {
        // A retracted child comes back by being relinked into its parent
        // (attachToCurrentParent() clears `retracted`) before it's
        // restarted. A retracted root - an {independent: true} repeater
        // stopped by its owner with retractRepeater() - has no parent to
        // relink it, so restarting it is what brings it back.
        if (this.retracted && this.parentRepeater === null) this.retracted = false;
        this.invalidateAction();
      },
      // `partial`: which of its partials read what changed, when it's a
      // read that's invalidated (see invalidateRepeater()).
      invalidateAction(partial) {
        invalidateRepeater(this, partial);
      },
      dispose() {
        // No explicit removal from the scheduler needed here (unlike the
        // old detatchRepeater() this replaced) - workStatus/inSortedQueue/
        // inATimeBucket are what track "is this repeater scheduled" now,
        // not list membership toggled from inside dispose(), and a
        // disposed-or-retracted repeater found sitting in a sortedQueue gets
        // discarded for free at pop time (see drainActivePipeline()).
        // Idempotent: a repeater already sitting dirty (e.g. through a
        // legitimate dependency invalidation) can also be reached directly
        // by its parent's finalizeChildren() in the very same rerun, if the
        // parent never re-links it either. children is already empty in
        // that case (the first dispose() moved it to pendingChildren) - so
        // there's nothing further to move, and doing it again would
        // overwrite pendingChildren with that emptiness, losing what the
        // first call had just stashed there.
        if (this.children.first !== null) {
          // Move this run's whole partial/child sequence to pending. Which
          // of it gets reused (relinked children, reconciled partials) is
          // still worked out lazily, one at a time, as the fresh run
          // actually reaches each position - see createNextPartial()/
          // attachToCurrentParent(). Every partial's *writings* are
          // unlinked from their timelines right now, unconditionally - a
          // read that happens before this repeater actually reruns
          // (another repeater interleaved via the dirty queue, or an
          // ancestor's own later code - see renderOnto.js case 1) must not
          // see this repeater's stale prior output; it needs to fall
          // through to whatever's now below it, same as always - this
          // repeater doesn't get to keep asserting a value it's already
          // known to be reconsidering, even before it's had its own chance
          // to rerun and confirm or replace it.
          //
          // The writing objects themselves aren't discarded, though -
          // marked stale and collected into this.staleWritings, keyed by
          // timeline rather than position, ready to be reused (same
          // object, relinked at its new position) the moment this
          // repeater's own fresh run writes that same property again -
          // see setHandlerObject()/finalizeStaleWritings(). That's what
          // lets a rerun whose structure changed enough since last time to
          // break positional reconciliation still recognize "I already
          // have a writing for this exact property" instead of always
          // creating a fresh one (and always notifying, even when nothing
          // really changed) - the actual gap this whole mechanism exists
          // to close. A *queue* per timeline, not a single writing:
          // this same repeater can easily write the same property more
          // than once in one run, at different positions (the classic
          // padding/spaceLeft pattern - "before", "between", and "after" a
          // child, all writes to the very same property, from three
          // different partials of this one repeater) - each needs to
          // reconcile against its own corresponding occurrence from last
          // run, not all three collapsing onto whichever one dispose()
          // happened to visit last. children.first is walked in the same
          // order every run (structural, creation order), so appending
          // here and consuming FIFO in setHandlerObject lines up the Nth
          // write this run with the Nth write last run.
          this.pendingNumbered = false; // see numberPendingChildren()
          let node = this.children.first;
          while (node !== null) {
            node.listMembership = "pending";
            if (node.type === "partial") {
              node.writings.forEach((writing, timeline) => {
                unlinkWriting(writing);
                writing.stale = true;
                if (this.staleWritings === null) this.staleWritings = new Map();
                let queue = this.staleWritings.get(timeline);
                if (typeof(queue) === 'undefined') {
                  queue = [];
                  this.staleWritings.set(timeline, queue);
                }
                queue.push(writing);
              });
            }
            node = node.nextSibling;
          }
          if (this.pendingChildren.first === null) {
            this.pendingChildren = this.children;
          } else {
            // Still holding what a run in progress hasn't reached yet:
            // disposed mid-run - retracted by its own run (see refresh()).
            // Added to it, not put in its place - replaced, what the run
            // hadn't reached would be lost, never retracted, still
            // subscribed to everything it read.
            let child = this.children.first;
            while (child !== null) {
              const next = child.nextSibling;
              appendToChildList(this.pendingChildren, child);
              child = next;
            }
          }
          this.children = createChildList();
        }
        this.currentPartial = null;
      },
      refresh() {
        const repeater = this; 
        const options = repeater.options;
        if (options.onRefresh) options.onRefresh(repeater);
        
        repeater.finishedRebuilding = false;

        // Reconciliation (if any) starts from the front of the previous
        // run's still-fully-intact sequence, consumed one partial/child at
        // a time as this run actually reaches each position - see
        // createNextPartial()/attachToCurrentParent().
        repeater.reconciling = repeater.pendingChildren.first !== null;
        const partial = createNextPartial(repeater);
        // Set fresh every run, not just once - see firstPartial's own
        // comment on why a stale reference across reruns would be wrong.
        repeater.firstPartial = partial;

        // Recorded action (cause and/or effect)
        repeater.invalidatedWhileRunning = false;
        repeater.isRecording = true;
        const contextBeforeThisRun = state.context;
        enterContext(partial);
        state.runningRepeaters++; // See "Transaction ends".
        try {
          repeater.returnValue = repeater.repeaterAction(repeater);
          state.runningRepeaters--;
        } catch (error) {
          state.runningRepeaters--;
          // Contain the damage: state.context is a single, module-level
          // pointer, not scoped to this repeater or this call - left
          // pointing into this run's own (now-abandoned) context tree,
          // every read/write anywhere in the process afterward would be
          // mis-attributed to this defunct position, corrupting completely
          // unrelated components' own reconciliation (a component's
          // render() or build() throwing is the common real-world trigger -
          // see cascade.DOM/src/test/singleNodeComponent.js). Unwind back to
          // wherever this repeater's own context was entered from, the
          // same as the success path eventually does (just immediately,
          // not after finalizeTouchedStaleWritings/finalizeChildren/
          // finishRebuilding below, none of which are safe to run against
          // a run that didn't finish - so this repeater's own
          // reconciliation state is left genuinely incomplete; only the
          // *rest of the process* is protected from it). Re-throws the
          // original error - this does not make a throwing repeaterAction
          // recoverable, only contained.
          repeater.isRecording = false;
          while (state.context !== null && state.context !== contextBeforeThisRun) {
            leaveContext(state.context);
          }
          throw error;
        }
        repeater.isRecording = false;
        updateContextState()

        // Retracted by its own run - by something the action brought up to
        // date first (a component's render bringing its creator's build up
        // to date, which no longer constructs that component at all - see
        // cascade.component's renderOnto()). retractRepeater() has already
        // done its part, its partial disposed, onRetract() fired: what
        // this run did after that - partials, children, writings - is as
        // gone as what it did before, so it goes the same way (without
        // firing onRetract() twice), and there's nothing left to finish.
        if (repeater.retracted) {
          repeater.dispose();
          finalizeChildren(repeater);
          finalizeStaleWritings(repeater);
          repeater.workStatus = null;
          repeater.invalidatedWhileRunning = false;
          while (state.context !== null && state.context !== contextBeforeThisRun) {
            leaveContext(state.context);
          }
          return repeater;
        }

        // The action may have created/relinked children, which closes the
        // current partial and opens new ones (see attachToCurrentParent) -
        // so by now repeater.currentPartial may be a later partial than
        // the one we entered above, not `partial` itself.
        const finalPartial = repeater.currentPartial;

        // Everything from here on runs with this repeater's context still
        // entered too - finishing the rebuild (whose onEstablish()/
        // onDispose() calls are anyone's code), the non-recorded action -
        // so it's unwound the same way as for a throwing action above.
        try {

        // Finish rebuilding while the final partial is still open, before
        // any of this run's stale writings are settled or abandoned below.
        // Merging a rebuilt twin back into its established object (see
        // mergeInto()) writes that object's properties again - from this
        // repeater, in this run - so those writes reclaim the previous
        // run's writings of the same properties, the same as any rewrite,
        // and a property that didn't change settles quietly. Done after
        // the abandon step instead, every property of every established
        // object would first be abandoned - notifying all its readers -
        // and only then rewritten. Within one pipeline that notification
        // is deferred and rechecked, so it cost nothing; a reader in a
        // parallel pipeline (a component's render reading what its own
        // independent build repeater merged) is notified immediately and
        // reruns for nothing.
        finishRebuilding(this);

        // The final partial's own claimed stale writings (see
        // attachToCurrentParent for every earlier partial's own writings -
        // this repeater's own final one never went through there).
        finalizeTouchedStaleWritings(finalPartial);

        // Anything marked stale at the start of this rerun (see dispose())
        // that no partial of this run ever claimed is genuinely gone now
        // (this repeater's own writings), and likewise for any of its
        // children never re-linked this run.
        finalizeStaleWritings(repeater);
        finalizeChildren(repeater);

        // Non recorded action (only effect)
        if (repeater.nonRecordedAction !== null) repeater.nonRecordedAction( repeater.returnValue );

        this.firstTime = false;
        } catch (error) {
          while (state.context !== null && state.context !== contextBeforeThisRun) {
            leaveContext(state.context);
          }
          throw error;
        }
        leaveContext( finalPartial );
        // Invalidated while it ran, by a read it had already made (see
        // invalidateRepeater()): run again, as for any invalidation that
        // arrives just after a run.
        if (repeater.invalidatedWhileRunning) {
          repeater.invalidatedWhileRunning = false;
          invalidateRepeater(repeater);
        }
        return repeater;
      }
    }
  }

  /***************************************************************
   *
   *  Rebuild shape analysis
   *
   *  Matching what a rebuild constructs *without* a build id to what the
   *  previous run constructed, by shape: the same kind of object, in the
   *  same place. Turned on per repeater, with
   *
   *    rebuildShapeAnalysis: {
   *      shapeRoot(),          // what this run built - an object, or an array
   *      signature(object),    // optional: what must match besides the class
   *                            // (a DOM element's tag name, say)
   *      setShapeRoot(root),   // optional: handed the root again, with every
   *                            // matched object replaced by its established one
   *    }
   *
   *  The previous run's shape can't be read back from its objects: an
   *  invalidated repeater's writings - their properties among them - are
   *  retracted the moment it's invalidated, until it reruns. So at the end
   *  of every run its shape is taken as plain data (takeShape()): each
   *  object this repeater constructed, its class and signature as of then,
   *  and, per property, the constructed objects (or arrays of them) it
   *  holds. This run's objects are read through their proxies - an
   *  established object rebuilt by build id forwards to its twin, which
   *  holds exactly this run's values - so no timeline is read here
   *  directly, and none of it is recorded (withoutRecording()): a rebuild
   *  must never come to depend on the objects it built.
   *
   *  (Along with the result, everything the run constructed with a build
   *  id but didn't put in it - a component built but not shown - since its
   *  build id keeps it alive, and what it holds must stay alive with it.)
   *
   *  Matching walks both shapes from the root down. An object rebuilt by
   *  build id is matched already (it *is* the established object) - only
   *  what it holds is matched further. Elsewhere, an array's objects
   *  without a build id are paired in order, skipping those with one on
   *  both sides (anything else - a null left in place of a child, say -
   *  holds its position, so leaving a child out shifts nothing) - which is why whatever can move, appear or disappear
   *  among its siblings wants a build id, and static structure doesn't. A
   *  pair matches if it's the same class with the same signature, and the
   *  established one isn't matched already; a matched object's properties
   *  are then matched the same way, and so on down.
   *
   *  A match makes the new object a twin of the established one, just as a
   *  build id would have: every reference to it in what this run
   *  constructed is replaced by the established object, whose identity -
   *  and state (see mergeInto()) - is kept, merged with the twin's
   *  properties. References the repeater can't see - in a closure, or
   *  somewhere unobservable - aren't replaced: an object referred to like
   *  that wants a build id.
   *
   ***************************************************************/

  function isConstructedIn(objectMap, value) {
    return isObservable(value) && objectMap[value[objectMetaProperty].id] === value;
  }

  function hasBuildId(object) {
    const buildId = object[objectMetaProperty].buildId;
    return buildId !== null && typeof(buildId) !== "undefined";
  }

  function shapeSignature(shapeAnalysis, object) {
    return shapeAnalysis.signature ? shapeAnalysis.signature(object) : null;
  }

  // The shape of `value` - see above. Only objects in `objectMap` (what
  // this repeater constructed) are part of it; anything else is someone
  // else's (a model, an object handed in from outside) and left out.
  function takeShape(shapeAnalysis, objectMap, value, seen) {
    if (value instanceof Array) {
      return value.map(each => takeShape(shapeAnalysis, objectMap, each, seen));
    }
    if (!isConstructedIn(objectMap, value) || seen.has(value)) return null;
    seen.add(value);
    const shape = {
      object: value,
      prototype: Object.getPrototypeOf(value),
      signature: shapeSignature(shapeAnalysis, value),
      slots: {},
    };
    for (let key in value) {
      const slot = value[key];
      if (slot instanceof Array) {
        if (slot.some(each => each instanceof Array || isConstructedIn(objectMap, each))) {
          shape.slots[key] = takeShape(shapeAnalysis, objectMap, slot, seen);
        }
      } else if (isConstructedIn(objectMap, slot)) {
        shape.slots[key] = takeShape(shapeAnalysis, objectMap, slot, seen);
      }
    }
    return shape;
  }

  // Match what this run built (`root`) against the previous run's shape.
  // Returns whether anything matched.
  function matchShape(repeater, shapeAnalysis, establishedShape, root) {
    const objectMap = repeater.newIdObjectShapeMap;
    let anyMatch = false;

    function setAsMatch(establishedObject, newObject) {
      establishedObject[objectMetaProperty].rebuildTwin = newObject;
      newObject[objectMetaProperty].establishedOriginal = establishedObject;
      // Not created after all - recreated.
      delete newObject[objectMetaProperty].pendingCreationEvent;
      delete newObject[objectMetaProperty].pendingOnEstablishCall;
      establishedObject[objectMetaProperty].pendingReCreationEvent = true;
      delete objectMap[newObject[objectMetaProperty].id];
      objectMap[establishedObject[objectMetaProperty].id] = establishedObject;
      anyMatch = true;
    }

    function matchValue(shape, value) {
      if (shape === null || typeof(shape) === "undefined") return;
      if (shape instanceof Array) {
        if (value instanceof Array) matchArray(shape, value);
        return;
      }
      if (!isConstructedIn(objectMap, value)) return;
      if (shape.object === value) {
        // Rebuilt by build id: the established object itself.
        matchSlots(shape, value);
        return;
      }
      const established = shape.object;
      if (hasBuildId(value) || hasBuildId(established)) return;
      if (established[objectMetaProperty].rebuildTwin !== null) return; // Matched already.
      if (Object.getPrototypeOf(value) !== shape.prototype) return;
      if (shapeSignature(shapeAnalysis, value) !== shape.signature) return;
      setAsMatch(established, value);
      matchSlots(shape, value);
    }

    // Objects with a build id whose contents were matched - each once.
    const matchedByBuildId = new Set();

    function matchSlots(shape, value) {
      if (hasBuildId(value)) {
        if (matchedByBuildId.has(value)) return;
        matchedByBuildId.add(value);
      }
      for (let key in shape.slots) matchValue(shape.slots[key], value[key]);
    }

    // Positions are counted without the objects with a build id, on both
    // sides - but everything else holds its place: a null (a child left out
    // with `cond ? child : null`, or showIf(false)), a string, a nested
    // array, a model. So leaving one child out doesn't shift the siblings
    // after it onto the wrong established objects - the same as flow.core's
    // own slotsIterator.
    function matchArray(shapes, values) {
      const byObject = new Map();
      const withoutBuildId = [];
      shapes.forEach(shape => {
        if (shape !== null && !(shape instanceof Array)) {
          byObject.set(shape.object, shape);
          if (hasBuildId(shape.object)) return;
        }
        withoutBuildId.push(shape);
      });
      let next = 0;
      values.forEach(value => {
        if (isConstructedIn(objectMap, value) && hasBuildId(value)) {
          const shape = byObject.get(value);
          if (shape) matchSlots(shape, value);
          return;
        }
        const shape = withoutBuildId[next++];
        if (value instanceof Array) {
          if (shape instanceof Array) matchArray(shape, value);
          return;
        }
        if (shape && !(shape instanceof Array)) matchValue(shape, value);
      });
    }

    matchValue(establishedShape.root, root);
    // Whatever was constructed with a build id again but not reached from
    // the result - not shown now, or not before (see takeShapes()): matched
    // through its build id already, so only what it holds is left to match,
    // against its shape wherever it was last time.
    establishedShape.withBuildId.forEach(shape => {
      if (isConstructedIn(objectMap, shape.object)) matchSlots(shape, shape.object);
    });
    return anyMatch;
  }

  // The shape of everything a run constructed: its result, and whatever it
  // constructed with a build id that isn't in the result - a component
  // built but not shown (see cascade.component's show()), kept alive by its
  // build id, whose own unkeyed contents must stay alive with it.
  function takeShapes(shapeAnalysis, objectMap, root) {
    const shapeRoot = takeShape(shapeAnalysis, objectMap, root, new Set());
    // Every object with a build id, in the result or not: the next run may
    // show one this run didn't, or hide one this run showed.
    const withBuildId = collectShapesWithBuildId(shapeRoot, []);
    const inResult = new Set(withBuildId.map(shape => shape.object));
    for (let id in objectMap) {
      const object = objectMap[id];
      if (hasBuildId(object) && !inResult.has(object)) {
        withBuildId.push(takeShape(shapeAnalysis, objectMap, object, new Set()));
      }
    }
    return { root: shapeRoot, withBuildId };
  }

  function collectShapesWithBuildId(shape, result) {
    if (shape === null || typeof(shape) === "undefined") return result;
    if (shape instanceof Array) {
      shape.forEach(each => collectShapesWithBuildId(each, result));
      return result;
    }
    if (hasBuildId(shape.object)) result.push(shape);
    for (let key in shape.slots) collectShapesWithBuildId(shape.slots[key], result);
    return result;
  }

  // A reference to a matched object, replaced by its established one - the
  // very same reference back if nothing in it changed. An array rebuilt
  // with replacements is frozen again if it was (see cascade.component's
  // frozen(): a frozen value is compared by content when merged).
  function translateReference(reference) {
    if (reference instanceof Array && !isObservable(reference)) {
      let changed = false;
      const translated = reference.map(fragment => {
        const result = translateReference(fragment);
        if (result !== fragment) changed = true;
        return result;
      });
      if (!changed) return reference;
      if (Object.isFrozen(reference)) Object.freeze(translated);
      return translated;
    }
    if (isObservable(reference) && reference[objectMetaProperty].establishedOriginal) {
      return reference[objectMetaProperty].establishedOriginal;
    }
    return reference;
  }

  function finishRebuilding(repeater) {
    if (repeater.finishedRebuilding) return;

    const options = repeater.options;
    if (options.onStartBuildUpdate) options.onStartBuildUpdate();

    if (repeater.options.rebuildShapeAnalysis) {
      const shapeAnalysis = repeater.options.rebuildShapeAnalysis;
      if (!repeater.newIdObjectShapeMap) repeater.newIdObjectShapeMap = {};

      withoutRecording(() => {
        const root = shapeAnalysis.shapeRoot();
        const anyMatch = repeater.establishedShape
          ? matchShape(repeater, shapeAnalysis, repeater.establishedShape, root)
          : false;
        if (!anyMatch) return;

        // Every reference to a matched object, in whatever this run
        // constructed, now refers to the established one.
        for (let id in repeater.newIdObjectShapeMap) {
          const object = repeater.newIdObjectShapeMap[id];
          const temporaryObject = object[objectMetaProperty].rebuildTwin;
          const holder = temporaryObject ? temporaryObject : object;
          const target = holder[objectMetaProperty].target;
          const handler = holder[objectMetaProperty].handler;
          if (target instanceof Array) translateArrayElementsSilently(handler, translateReference);
          else translateTargetValuesSilently(handler, translateReference);
          // Through the timeline read/write interface, for the plain
          // data properties that live in handler.timelines (an array's
          // other properties too).
          const time = writeTimeOf(handler);
          const writer = writerOf(handler);
          timelineDataKeys(handler, time, writer).forEach(function(key) {
            const value = readTimelineValue(handler, key, time, writer);
            const translated = translateReference(value);
            if (translated !== value) writeTimelineValueSilently(handler, key, translated, time, writer);
          });
        }
        if (shapeAnalysis.setShapeRoot) {
          const translatedRoot = translateReference(root);
          if (translatedRoot !== root) shapeAnalysis.setShapeRoot(translatedRoot);
        }
      });

      // Merge the rebuilt ones - by build id, or matched by shape - into
      // their established objects.
      for(let id in repeater.newIdObjectShapeMap) {
        let object = repeater.newIdObjectShapeMap[id];
        const temporaryObject = object[objectMetaProperty].rebuildTwin;
        if (temporaryObject) {
          temporaryObject[objectMetaProperty].establishedOriginal = null;
          temporaryObject[objectMetaProperty].isRebuildTwin = false;
          object[objectMetaProperty].rebuildTwin = null;
          mergeInto(object, temporaryObject, innerMeta(object));

          // Send recreate event (for a match by shape - one by build id
          // sent its own when it was constructed)
          if (object[objectMetaProperty].pendingReCreationEvent) {
            delete object[objectMetaProperty].pendingReCreationEvent;
            emitReCreationEvent(object[objectMetaProperty].handler);
          }
        } else {
          // Send create event
          if (object[objectMetaProperty].pendingCreationEvent) {
            delete object[objectMetaProperty].pendingCreationEvent;
            emitCreationEvent(object[objectMetaProperty].handler);
          }

          establish(object);
        }
      }

      // Send dispose event - identity, not just the id: a build id rebuilt
      // as a different kind of object (see observable()) holds a
      // replacement, and the object it replaced is gone just the same.
      if (repeater.idObjectShapeMap) {
        for (let id in repeater.idObjectShapeMap) {
          if (repeater.newIdObjectShapeMap[id] !== repeater.idObjectShapeMap[id]) {
            dispose(repeater.idObjectShapeMap[id]);
          }
        }
      }

      // This run's shape, for the next run to match against.
      const newObjectMap = repeater.newIdObjectShapeMap;
      repeater.establishedShape = withoutRecording(
        () => takeShapes(shapeAnalysis, newObjectMap, shapeAnalysis.shapeRoot())
      );
    } else {
      // Merge those with build ids. 
      for (let buildId in repeater.newBuildIdObjectMap) {
        let created = repeater.newBuildIdObjectMap[buildId];
        const temporaryObject = created[objectMetaProperty].rebuildTwin;
        if (temporaryObject !== null) {
          // Push changes to established object.
          created[objectMetaProperty].rebuildTwin = null;
          // created[objectMetaProperty].isRebuildTwin = false; // Consider? Should this be done on 
          temporaryObject[objectMetaProperty].isRebuildTwin = false; 
          mergeInto(created, temporaryObject, innerMeta(created));
        } else {
          establish(created);
        }
      }

      // Send dispose messages
      if (repeater.buildIdObjectMap) {
        for (let buildId in repeater.buildIdObjectMap) {
          // Identity, not just "is the key still there": a key rebuilt as a
          // different kind of object (see observable()'s build-id match) is
          // present this run too, but holds the replacement - the established
          // object it replaced is gone just the same.
          if (repeater.newBuildIdObjectMap[buildId] !== repeater.buildIdObjectMap[buildId]) {
            dispose(repeater.buildIdObjectMap[buildId]);
          }
        }
      }
    }

    // Set new buildId map
    repeater.buildIdObjectMap = repeater.newBuildIdObjectMap;
    repeater.newBuildIdObjectMap = {};

    // Set new id map
    repeater.idObjectShapeMap = repeater.newIdObjectShapeMap;
    repeater.newIdObjectShapeMap = {};
    
    repeater.finishedRebuilding = true;
    if (options.onEndBuildUpdate) options.onEndBuildUpdate();
  }

  /**
   * An object's lifecycle: established once, disposed once it's gone for
   * good - with onEstablish()/onDispose() called on it, if it has them.
   * What a build constructs gets both from the rebuild (finishRebuilding(),
   * finalize()); an object created any other way - one that a component
   * creates and keeps itself, say - gets them from whoever owns it,
   * calling these very same functions (see cascade.component's
   * Component.establish()/dispose()). So an owned object's lifecycle is
   * exactly a built one's, events and all.
   *
   * establish() does nothing for an object already established (unless a
   * rebuild has it pending - see observable()), and returns the object.
   */
  function establish(object) {
    const objectMeta = object[objectMetaProperty];
    if (objectMeta.pendingOnEstablishCall || !objectMeta.established) {
      delete objectMeta.pendingOnEstablishCall;
      objectMeta.established = true;
      if (typeof(objectMeta.target.onEstablish) === "function") object.onEstablish();
    }
    return object;
  }

  function dispose(object) {
    const objectMeta = object[objectMetaProperty];
    emitDisposeEvent(objectMeta.handler);
    if (typeof(objectMeta.target.onDispose) === "function") object.onDispose();
  }

  function finalize(object) {
    // Note: We cannot throw error if no build id, as this might be called externally with non-build id objects
    // Note: This might be inside the first run, so we cannot assume a temporary object. 
    // Note: We cannot make any sensible test if we are in a repeater, since we do not know the identity of the repeater anyway 
    const temporaryObject = object[objectMetaProperty].rebuildTwin;
    if (temporaryObject !== null) {
      
      // A re-build, push changes to established object.
      object[objectMetaProperty].rebuildTwin = null;
      temporaryObject[objectMetaProperty].isRebuildTwin = false; 
      mergeInto(object, temporaryObject, innerMeta(object));

      

    } else {
      // A new build, send create on establish message (if we were just created with key in a repeater)
      establish(object);
    }

    return object; 
  }

  function repeat() { // description(optional), action
    // Arguments
    let description = '';
    let repeaterAction;
    let repeaterNonRecordingAction = null;
    let options;

    const args = (arguments.length === 1 ?
                  [arguments[0]] :
                  Array.apply(null, arguments));
    
    if (typeof(args[0]) === 'string') {
      description = args.shift();
    } else if (requireRepeaterName) {
      throw new Error("Every repeater has to be given a name as first argument. Note: This requirement can be removed in the configuration.");
    }

    if (typeof(args[0]) === 'function') {
      repeaterAction = args.shift();
    }

    if (typeof(args[0]) === 'function' || args[0] === null) {
      repeaterNonRecordingAction = args.shift();
    }
    
    if (typeof(args[0]) === 'object') {
      options = args.shift();
    }
    if (!options) options = {};

    // {independent: true}: a new pipeline of its own even when created from
    // inside another repeater's run - never that repeater's child, never
    // retracted along with it, never part of its partial chain (so the
    // creator's own pipeline operations never have to visit it). Runs at
    // the creator's own time level unless `time` says otherwise, which
    // makes the two *parallel* pipelines - see compareWritingToReader():
    // each reads the other's latest writings, and each property has one
    // writer pipeline per level. Its first run is still synchronous, right
    // here, pushed onto the context stack above the creator's own partial;
    // later on, a creator that needs a fresh result mid-run can pull it the
    // same way with refreshIfNeeded(). Its lifecycle is the creator's
    // responsibility: retractRepeater() stops it, restart() resumes it.
    const independent = options.independent === true;
    if (typeof(options.time) !== "undefined"
      && !(Number.isInteger(options.time) && options.time >= 0 && options.time < configuration.timeLevels)) {
      throw new Error("repeat(): time " + options.time + " is outside this world's time levels, 0 to " + (configuration.timeLevels - 1) + " - see getWorld({ timeLevels }).");
    }
    const inheritedTime = (independent && typeof(options.time) === "undefined" && state.context !== null)
      ? currentTime()
      : undefined;

    if( warnOnNestedRepeater && state.inActiveRecording && !independent ){
      let parentDesc = state.context.description;
      if( !parentDesc && state.context.parent ) parentDesc = state.context.parent.description;
      if( !parentDesc ){
        parentDesc = 'unnamed';
      }
      if (configuration.traceWarnings) console.warn(Error(`repeater ${description||'unnamed'} inside active recording ${parentDesc}`));
    }
    
    // Activate!
    const repeater = createRepeater(description, repeaterAction, repeaterNonRecordingAction, options, finishRebuilding);
    // Establish chain membership *before* the first refresh() - attachToCurrentParent()
    // below sets parentRepeater too, but it only runs after refresh() returns,
    // too late for createNextPartial() to have a chainHead to insert this
    // repeater's very first partial into. The parent (if any) is exactly
    // whichever partial is currently executing right now.
    const parentContext = (!independent && state.context && state.context.type === "partial") ? state.context : null;
    repeater.parentRepeater = parentContext ? parentContext.repeater : null;
    repeater.chainHead = repeater.parentRepeater ? repeater.parentRepeater.chainHead : createChainHead(repeater);
    if (typeof(inheritedTime) !== "undefined") repeater.chainHead.time = inheritedTime;
    const result = repeater.refresh();
    // If created while nested inside another repeater's execution, this
    // repeater automatically becomes its child - closing the parent's
    // current partial and opening a fresh one for whatever parent code
    // comes next. See attachToCurrentParent().
    if (!independent) attachToCurrentParent(repeater);
    if (state.context === null) flushArrayMirrors();
    settleTransaction();
    return result;
  }

  // Reattach a previously-created repeater as a child of whichever
  // repeater is currently executing - pure reattachment, never a trigger
  // of its own, and (unlike in an earlier version of this function) never
  // a checkpoint for resolving anything either: whether oldRepeater is
  // dirty, flagged, or clean, that's settled entirely by
  // drainActivePipeline()'s own position-ordered walk of its pipeline's
  // sortedQueue, not by however a parent's own execution happens to reach it.
  // That walk already guarantees a repeater is always processed relative
  // to everything else at the correct position - a child's firstPartial
  // is always later than its parent's (the parent's own execution is what
  // creates the child), so the sortedQueue alone puts every repeater in the
  // right order without linkRepeater needing to do anything about it. If
  // oldRepeater is (now, or already) dirty or flagged, cascade's own
  // scheduler refreshes/resolves it on its own schedule, independent of
  // when this is called; if it's clean, this is a no-op beyond the
  // reattachment itself - no rerun, no state loss. Component/child
  // identity (which old repeater corresponds to which new render call) is
  // entirely the caller's responsibility - cascade only exposes this
  // primitive.
  // Pure reattachment as far as a genuinely *invalid* oldRepeater is
  // concerned - cascade's own scheduler refreshes it on its own schedule
  // (via the sortedQueue), independent of when this is called, exactly as
  // documented below. But a merely *flagged* one is different: this is
  // the wavefront genuinely arriving at oldRepeater's own position (its
  // parent's execution reaching this exact call is what "the wavefront
  // reaches here" means), and it may be the *only* place that arrival is
  // ever detected - draining the sortedQueue only happens after the whole
  // *root's* refresh() already returns, which is too late if the parent's
  // own later code (right after this call) needs to see the effect of
  // resolving oldRepeater's flag (see renderOnto.js's case 1: the
  // "after" write needs a flagged sibling's writing already retracted,
  // not still linked, and that can only happen if the flag is resolved
  // right here, inline, not deferred to the sortedQueue). So a flagged
  // oldRepeater is resolved on the spot, via the same processRepeater()
  // the sortedQueue itself uses - if that finds a genuine change, it calls
  // invalidateRepeater() (dispose() runs immediately; the repeater's own
  // *refresh* is left for the sortedQueue to pick up later, same as ever - see
  // scheduleWork()'s own inSortedQueue dedup, which naturally lets this happen
  // without double-scheduling).
  function linkRepeater(oldRepeater) {
    if (oldRepeater.workStatus === 'flagged') {
      processRepeater(oldRepeater);
    }
    attachToCurrentParent(oldRepeater);
    return oldRepeater;
  }

  /***************************************************************
   *
   *  Repeater scheduling: pipelines, wavefronts, parking
   *
   *  A "pipeline" is one root repeater's whole tree - everything sharing
   *  its chainHead - always executing within exactly one time level (see
   *  createChainHead()). state.workQueue holds one {active, parked} pair
   *  of FIFOs per level; the unit sitting in those FIFOs is a *pipeline*
   *  (its chainHead), not an individual repeater - "a pipeline is really
   *  just an invalidated repeater from the outside". A pipeline's own
   *  internal work - which of its repeaters actually need attention - is
   *  tracked on the chainHead itself: `sortedQueue` (position-ordered, by each
   *  repeater's firstPartial), `parkedRepeaters` (repeaters that arrived
   *  behind this pipeline's own wavefront this wave, waiting for the
   *  next), and `wavefront` (how far this pipeline has gotten, this
   *  active session).
   *
   *  Only repeaters ever occupy a sortedQueue/parkedRepeaters slot - a partial
   *  can never usefully run on its own, so a flagged *reading* (tracked
   *  per-entry, on repeater.flagRecords) always resolves to "does the
   *  whole owning repeater need to rerun", never to running a partial in
   *  isolation. And the pipeline's own root repeater never occupies a
   *  sortedQueue slot either - nothing can have an earlier position than the
   *  thing that created everything else in its own tree, so
   *  drainActivePipeline() checks it directly, unconditionally, before
   *  ever touching the sortedQueue.
   *
   *  Each repeater carries workStatus (null | 'invalid' | 'flagged') -
   *  'invalid' always wins and is never downgraded back to 'flagged' (see
   *  flagRepeaterEntry()) - plus two separate dedup flags for the two
   *  different places a repeater can be waiting: inSortedQueue for a nested
   *  repeater sitting in its chainHead's sortedQueue, inATimeBucket for a root
   *  repeater whose chainHead is sitting in a workQueue bucket. A root
   *  repeater's own inSortedQueue stays false forever - it never enters a sortedQueue -
   *  so anything that needs "is this repeater already scheduled" has to
   *  ask the right one of the two, not assume either applies uniformly.
   *
   *  "Behind the wavefront" - see scheduleWork() - covers two distinct
   *  cases with the same rule: new work discovered *within* the pipeline
   *  currently being drained, at or before wherever it's already gotten
   *  to (the back-reference case: something later just wrote to
   *  something earlier); and new work arriving for a pipeline that's
   *  merely sitting *parked* (its own sortedQueue emptied this wave, but it's
   *  still waiting on leftover parkedRepeaters) - even if the new work is
   *  entirely unrelated to why it was parked, it still waits for the same
   *  next wave, no early reactivation. Either way it goes into
   *  parkedRepeaters, not the sortedQueue - waves move strictly forward, and
   *  nothing is allowed to make one backtrack.
   *
   *  ...except flush() (see there), the one deliberate escape hatch: while
   *  state.flushing > 0, exactly this kind of "would park" case instead
   *  retreats the wave - the outer workQueueTimeLock, or a pipeline's own
   *  wavefront - and sets state.waveRetreated, which checkWaveRetreat()
   *  inspects once, right after every processRepeater() call (never
   *  mid-refresh), to hand the pipeline currently being drained back in a
   *  resumable state if the retreat reached past it.
   *
   ***************************************************************/

  // A stand-in for a real sortedQueue, given how small a pipeline's own pending
  // work is expected to be in practice - a plain array kept sorted by
  // each repeater's firstPartial, compared live via compareWriterOrder
  // (never a cached order number - see createChainHead()'s own comment on
  // why that matters once releaseChainPressure can renumber neighbors out
  // from under a stored value). Worth revisiting with an actual sortedQueue if a
  // pipeline's own sortedQueue ever turns out to hold enough repeaters at once
  // for the O(n) insert/pop here to matter.
  function sortedQueueInsert(sortedQueue, repeater) {
    let i = sortedQueue.length;
    while (i > 0 && compareWriterOrder(sortedQueue[i - 1].firstPartial, repeater.firstPartial) > 0) {
      i--;
    }
    sortedQueue.splice(i, 0, repeater);
  }

  function sortedQueuePopMin(sortedQueue) {
    return sortedQueue.shift();
  }

  function appendToLevelList(chainHead, level, which) {
    const list = state.workQueue[level][which];
    chainHead.previousQueued = list.last;
    chainHead.nextQueued = null;
    if (list.last !== null) list.last.nextQueued = chainHead; else list.first = chainHead;
    list.last = chainHead;
  }

  function unlinkFromLevelList(chainHead, level, which) {
    const list = state.workQueue[level][which];
    if (list.first === chainHead) list.first = chainHead.nextQueued;
    if (list.last === chainHead) list.last = chainHead.previousQueued;
    if (chainHead.nextQueued !== null) chainHead.nextQueued.previousQueued = chainHead.previousQueued;
    if (chainHead.previousQueued !== null) chainHead.previousQueued.nextQueued = chainHead.nextQueued;
    chainHead.nextQueued = null;
    chainHead.previousQueued = null;
  }

  // Like appendToLevelList, but at the front - used only to give a
  // flush()-abandoned pipeline priority to resume ahead of whatever else
  // is already waiting at its level (see checkWaveRetreat()).
  function prependToLevelList(chainHead, level, which) {
    const list = state.workQueue[level][which];
    chainHead.previousQueued = null;
    chainHead.nextQueued = list.first;
    if (list.first !== null) list.first.previousQueued = chainHead; else list.last = chainHead;
    list.first = chainHead;
  }

  // Ensure chainHead is correctly placed in its own level's outer
  // bucket - active if its level is still ahead of the lock, parked if
  // the sweep has already moved past it (see the module comment above on
  // why a level that's been passed never reopens this wave). A no-op if
  // it's already exactly where it belongs, so callers never need to
  // check queueMembership themselves first. Never touches anything while
  // this chainHead is the one currently being drained - see
  // drainActivePipeline(), which owns placing it once its session ends.
  //
  // flush(): if the lock has already passed this chainHead's own level,
  // that would normally mean parking - but with flushing > 0, the
  // application has asked for this wave to reach back instead, so the
  // lock itself retreats to just before this level, and waveRetreated is
  // set for checkWaveRetreat() to notice, between repeaters, that
  // whatever's currently being drained needs to be set aside for this.
  function ensurePipelineActiveOrParked(chainHead) {
    if (chainHead === state.activePipeline) return;
    if (state.flushing > 0 && chainHead.time <= state.workQueueTimeLock) {
      state.workQueueTimeLock = chainHead.time - 1;
      state.waveRetreated = true;
    }
    const wantParked = chainHead.time <= state.workQueueTimeLock;
    const want = wantParked ? 'parked' : 'active';
    if (chainHead.queueMembership === want) return;
    if (chainHead.queueMembership !== null) {
      unlinkFromLevelList(chainHead, chainHead.time, chainHead.queueMembership);
    }
    appendToLevelList(chainHead, chainHead.time, want);
    chainHead.queueMembership = want;
  }

  // The single place any repeater - root or nested, newly invalid or
  // newly flagged - gets placed into the scheduler. Never decides *what*
  // kind of work it is (see invalidateRepeater()/flagRepeaterEntry(),
  // which set workStatus before calling this); purely about *where* it
  // goes.
  // {pulledBy: puller} (a repeater, or a function returning one): this
  // repeater's work is not done on its own schedule, but when `puller`
  // pulls it (refreshIfNeeded()) - so pending work here invalidates
  // `puller` instead of queuing this repeater. For an {independent: true}
  // repeater whose results another pipeline must never see mid-rerun: a
  // component's build repeater, whose writings (the properties of
  // everything it constructed) are retracted the moment it's invalidated.
  // Queued on its own, anything rendered from those properties could run
  // before it does and read them as missing; pulled by its render
  // repeater instead, it always runs first - the render repeater comes
  // before everything it renders (see Component.js's
  // buildOneStep()).
  //
  // A retracted puller (a component that isn't being rendered right now)
  // leaves the work pending: nothing needs this repeater's results while
  // nobody's pulling them, so it isn't run at all - it stays invalid, not
  // queued, and is brought up to date whenever the puller comes back and
  // pulls it. Its state (for a build repeater: which object each build key
  // belongs to) is kept throughout.
  //
  // Falls back to ordinary scheduling (returns false) when there's no
  // puller to hand the work to - not created yet - or the puller is running
  // right now: invalidating a repeater mid-run from outside would dispose
  // it under its own feet; this repeater then runs on its own afterwards
  // and the puller, reading its results, reruns from that.
  function scheduleThroughPuller(repeater) {
    const pulledBy = repeater.options.pulledBy;
    const puller = typeof(pulledBy) === "function" ? pulledBy() : pulledBy;
    if (!puller) return false;
    if (puller.retracted) return true;
    // Running right now: its action is executing (isRecording). Walking
    // state.context up to it isn't enough on its own - a write at initial
    // time (accessInitialValues(), which setState() uses) has no context at
    // all while it runs. Found via a portal inside a FlipAnimationContainer:
    // the contents' build, pulled while the container expands, assigns the
    // portal's contents with setState() - invalidating the portal's build,
    // pulled by that same, running, container.
    if (puller.isRecording) return false;
    for (let context = state.context; context; context = context.parent) {
      if (context.type === "partial" && context.repeater === puller) return false;
    }
    if (puller.workStatus !== 'invalid') invalidateRepeater(puller);
    return true;
  }

  function scheduleWork(repeater) {
    const chainHead = repeater.chainHead;
    if (repeater.options.pulledBy && scheduleThroughPuller(repeater)) return;
    if (repeater.parentRepeater === null) {
      if (repeater.inATimeBucket) return;
      repeater.inATimeBucket = true;
      ensurePipelineActiveOrParked(chainHead);
      return;
    }
    if (repeater.inSortedQueue) return;
    repeater.inSortedQueue = true;
    ensurePipelineActiveOrParked(chainHead);
    const withinActivePipeline = chainHead === state.activePipeline;
    const behindWavefront = withinActivePipeline
      ? compareWriterOrder(repeater.firstPartial, chainHead.wavefront) <= 0
      : chainHead.time <= state.workQueueTimeLock;
    // flush(): a back-reference within the pipeline currently being
    // drained would normally park until the next wave - reprocess it
    // within this same wave instead. No need to actually move
    // chainHead.wavefront back for this: sortedQueueInsert already places the
    // repeater at its correct position, so the sortedQueue-loop's next pop picks
    // it up in order regardless of where wavefront currently sits.
    if (behindWavefront && withinActivePipeline && state.flushing > 0) {
      state.waveRetreated = true;
      sortedQueueInsert(chainHead.sortedQueue, repeater);
    } else if (behindWavefront) {
      chainHead.parkedRepeaters.push(repeater);
    } else {
      sortedQueueInsert(chainHead.sortedQueue, repeater);
    }
  }

  // The genuine-invalidation entry point - replaces the old
  // repeaterDirty(). 'invalid' always wins over 'flagged' and is never
  // downgraded back (see flagRepeaterEntry()).
  //
  // A repeater that is running right now (its action is on the stack -
  // isRecording) is never disposed here: that would pull its run out from
  // under it (dispose() moves the run's partials away and clears
  // currentPartial, and the run crashes finishing). Restored from Flow's
  // causality, which skipped any observer found on the stack of running
  // contexts - by isRecording rather than by walking state.context, since
  // a write at initial time (accessInitialValues(), setState()) has no
  // context to walk. Such an invalidation is one of two things:
  //  - a read of its *previous* run, from a partial this run hasn't
  //    reached yet (old partials keep their sources until the run reaches
  //    them - see createNextPartial()): nothing - the run in progress
  //    either reads it afresh when it gets there, or drops the partial.
  //  - a read this run has already made (or is making): the run has used a
  //    value that has changed since - it's rerun right after it finishes
  //    (see refresh()), rather than left stale.
  // Only reachable through eager notifications - a write from a parallel
  // pipeline, or at initial time; within a pipeline, a later write never
  // invalidates an earlier reader eagerly (see flagRepeaterEntry()).
  function invalidateRepeater(repeater, partial) {
    if (repeater.isRecording) {
      if (!partial || partial.listMembership !== "pending") repeater.invalidatedWhileRunning = true;
      return;
    }
    repeater.dispose();
    repeater.flagRecords = null;
    repeater.workStatus = 'invalid';
    scheduleWork(repeater);
    refreshAllDirtyRepeaters();
  }


  // Record that `entry` (still sitting, untouched, in
  // `previousWriting.observers`) might belong on a closer writing instead
  // - found overtaken, but with a value that genuinely differed at
  // discovery time, so acting on it immediately would risk exactly the
  // "invalidation travels faster than the computation front" problem: the
  // change that overtook it might yet be undone by something between here
  // and wherever `entry`'s own repeater actually gets reached. Idempotent
  // per entry (guarded by entry.flagged) - a second, even-closer writing
  // appearing before this is ever resolved just leaves it flagged once,
  // to be resolved fresh (against whatever's authoritative *then*) rather
  // than layered with a second, redundant guess now.
  function flagRepeaterEntry(repeater, entry, previousWriting) {
    entry.flagged = true;
    if (repeater.flagRecords === null) repeater.flagRecords = [];
    repeater.flagRecords.push({ entry, previousWriting });
    if (repeater.workStatus === null) {
      repeater.workStatus = 'flagged';
      scheduleWork(repeater);
    }
    // else: already 'invalid' or already 'flagged' - either way already
    // scheduled, flagRecords just grew, nothing more to place.
  }

  // Actually settle every flag record `repeater` is currently carrying.
  // Called only from processRepeater() - reached either opportunistically,
  // via linkRepeater() the instant its parent's own execution arrives at
  // repeater's position, or later via drainActivePipeline()'s own
  // position-ordered walk of its pipeline's sortedQueue - which has already
  // confirmed repeater.workStatus === 'flagged', meaning nothing has
  // invalidated this repeater for real since it was flagged
  // (invalidateRepeater() always wins over a mere flag and is never
  // itself downgraded - see flagRepeaterEntry()), so every record here is
  // still live and worth actually checking. Two *live* reads, taken at
  // this same moment, are all that's needed per record - not any snapshot
  // of history: `previousWriting`'s own current value (still accurate,
  // since nothing genuinely changed it without going through its own
  // ordinary invalidation - see migrateOvertakenObserversFor's own
  // reasoning) versus an entirely fresh resolution of the same (timeline,
  // time, writer) position, walked from scratch against whatever's linked
  // right now. A mutated-in-place writing along the way is never a
  // problem, because neither side of this comparison depends on any
  // intermediate state that could have been overwritten - see the
  // flagged-list design discussion this came out of.
  function resolveFlaggedRepeater(repeater) {
    const records = repeater.flagRecords;
    repeater.flagRecords = null;
    if (records === null || records.length === 0) return;

    let invalidatedByArray = false;
    records.forEach(({ entry, previousWriting }) => {
      entry.flagged = false;
      if (previousWriting.timeline.isArray) {
        previousWriting.observersAllFlagged = false;
        // An array read checks itself - see recheckArrayEntry().
        if (!invalidatedByArray && recheckArrayEntry(entry, previousWriting)) {
          invalidatedByArray = true;
          invalidateRepeater(repeater);
        }
        return;
      }
      let fresh = seekWriting(previousWriting.timeline, entry.time, entry.writer);
      // A read and a later write to the same property, from within the
      // very same partial, share the identical (time, writer) position -
      // so if this reader also happens to write this same property later
      // in its own execution (the ordinary read-then-write shape - see
      // renderOnto.js), seekWriting can resolve straight to *that*,
      // rather than to whatever was actually linked at the moment this
      // reader read. That write didn't exist yet at read time; what this
      // reader actually saw is whatever's immediately before it.
      if (fresh.writer === entry.writer && fresh.previous !== null) {
        fresh = fresh.previous;
      }
      if (fresh === previousWriting) return; // nothing actually closer is linked anymore (e.g. it was itself retracted) - previousWriting is still the right answer, nothing to do
      const changed = !writingsHaveSameEffectiveValue(previousWriting, fresh);
      relocatePropertyObserverEntry(previousWriting, fresh, entry);
      if (changed) {
        // Direct, not via invalidateObserver(entry.observer, ...) - we're
        // already holding the repeater itself, and workStatus is the one
        // thing that actually needs setting; calling invalidateRepeater()
        // more than once in this loop (if several records all turn out
        // changed) is harmless - dispose() and scheduleWork() are both
        // idempotent.
        invalidateRepeater(repeater);
      }
    });
  }

  // A partial that finalizeChildren() finds still sitting unconsumed in
  // pendingChildren never got picked up by createNextPartial() (either its
  // owning repeater is being permanently abandoned, not rerun, or the fresh
  // run's structure diverged before reaching it) - its position in the
  // chain is genuinely done for good, so free it up for reuse by whatever
  // eventually falls between its old neighbors, rather than leaving it
  // permanently spent. Its *writings* are a separate, repeater-scoped
  // concern now - see finalizeStaleWritings(), which handles every one of
  // this partial's own writings (along with every other partial this same
  // repeater ever produced) uniformly, regardless of which specific
  // partial-slot produced them or whether that slot itself got reconciled
  // this run.
  function retractPartialChainSlot(partial) {
    removePartialFromChain(partial.repeater.chainHead, partial);
  }

  // Genuinely retract a writing that turned out to have nothing further
  // to say (never claimed by any write this run) - already unlinked from
  // its timeline since dispose() (see there). Unlike
  // migrateOvertakenObserversFor/retireWritingOnto, there's no single
  // "newWriting" to hand observers off to here - whatever's now
  // authoritative for each one depends on that entry's own (time, writer),
  // which can differ observer to observer, so a partial (tree) observer is
  // simply flagged against this now-permanently-retired `writing` (exactly
  // as an overtaken one would be) and left for resolveFlaggedRepeater to
  // seek fresh, on its own, whenever it's actually reached - `writing`
  // itself is done changing forever at this point, so its `.value` stays
  // a safe, stable reference for that later comparison. A non-partial
  // (invalidator) observer has no such wavefront to wait for, so it's
  // still notified immediately, same as always.
  function abandonStaleWriting(writing) {
    if (writing.timeline.isArray) {
      abandonStaleArrayWriting(writing);
      return;
    }
    // Whether the key is there, from this position on, may change with it
    // gone: a key this repeater added (or deleted) last run, and no longer
    // does - so what enumerates after it (Object.keys, in, for-in) reruns.
    const handler = writing.timeline.handler;
    const presentNow = seekWriting(writing.timeline, writing.time, writing.writer).set;
    if (presentNow !== writing.set) {
      invalidateEnumerateObservers(handler, writing.timeline.key, writing.time, writing.writer);
    }
    if (writing.observers !== null) {
      // Every reader told before any of them reruns.
      const entries = collectOvertakenPropertyObservers(writing, () => true);
      postponeInvalidationsAndDo(() => entries.forEach((entry) => {
        if (entry.flagged) return;
        if (entryNeedsDeferredTreatment(entry, writing.writer)) {
          flagRepeaterEntry(entry.observer.repeater, entry, writing);
        } else {
          invalidateObserver(entry.observer, writing.timeline.handler.proxy, writing.timeline.key);
        }
      }));
    }
    writing.stale = false;
    writing.hasNextValue = false;
    writing.nextValue = undefined;
    writing.nextSet = false;
  }

  // Called whenever a partial closes (see attachToCurrentParent(), and
  // refresh() for a repeater's own final partial) - resolve every stale
  // writing THIS SPECIFIC PARTIAL claimed this run (see setHandlerObject's
  // staleWritings-queue lookup) into "reused, no real change" or
  // "genuinely changed, notify": the buffered nextValue is the real
  // answer, compared now - for the first and only time - against what it
  // was before this run (not once per intermediate write within this same
  // partial - see setHandlerObject's own comment on why that matters: a
  // property this partial sets, unsets, and sets again must settle once,
  // not flap).
  //
  // Deliberately scoped to *this partial*, not deferred to the whole
  // repeater's run finishing (createPartial()'s own comment on
  // touchedStaleWritings has the reasoning): whoever reads what this
  // partial just wrote - a later partial of this same repeater, a child
  // repeater, anyone interleaved via the dirty queue - needs to see that
  // notification in real time, synchronously, the moment this partial's
  // own code finishes, the same as an ordinary (non-stale) write already
  // does.
  function finalizeTouchedStaleWritings(partial) {
    settleTouchedArrayWritings(partial);
    if (partial.touchedStaleWritings === null) return;
    partial.touchedStaleWritings.forEach(function(writing) {
      writing.stale = false;
      const changed = writing.set !== writing.nextSet
        || (writing.nextSet && !sameAsPrevious(writing.value, writing.nextValue));
      if (changed) {
        const presenceChanged = writing.set !== writing.nextSet;
        writing.value = writing.nextSet ? writing.nextValue : undefined;
        writing.set = writing.nextSet;
        invalidateWritingObservers(writing, writing.timeline.handler.proxy, writing.timeline.key);
        if (presenceChanged) invalidateEnumerateObservers(writing.timeline.handler, writing.timeline.key, writing.time, writing.writer);
      }
      writing.hasNextValue = false;
      writing.nextValue = undefined;
      writing.nextSet = false;
      // Deliberately after the notify-if-different above, not before (see
      // setHandlerObject's own `justInserted` ordering comment for the
      // same reasoning, one level removed): a reader migrated onto
      // `writing` here got its own independent, correct "did anything
      // change from *my* perspective" verdict at migration time, compared
      // against whatever `writing.previous` was - that's unrelated to
      // whether `writing` itself just changed from *its own* prior value
      // (the comparison just above). Migrating first would let a reader
      // migration judged as "no real change" get swept up anyway by
      // writing's own unrelated before/after check, the moment it lands
      // in `writing.observers`.
      migrateOvertakenObserversFor(writing);
    });
    partial.touchedStaleWritings = null;
  }

  // Once this repeater's whole run finishes (see refresh()) - or, if it's
  // being permanently retracted (never getting another run at all) -
  // anything still left in staleWritings' queues was never claimed by any
  // write from any of this run's partials (every partial that could have
  // claimed it has already closed - see finalizeTouchedStaleWritings()
  // for whatever *was* claimed, already resolved by the time this runs):
  // it's really gone. Timeline-identity-keyed throughout (queued per
  // timeline, not positional), and strictly scoped to writings this exact
  // repeater itself produced - a writing is never reused across repeater
  // boundaries (see the A-writes-x/B-writes-x discussion this design came
  // out of: neither direction is safe, since whichever of two repeaters
  // runs first can't yet know what the other is about to do).
  function finalizeStaleWritings(repeater) {
    if (repeater.staleWritings === null) return;
    repeater.staleWritings.forEach(function(queue) {
      queue.forEach(abandonStaleWriting);
    });
    repeater.staleWritings = null;
  }

  // Dispatch a popped/checked repeater according to whatever it actually
  // needs, clearing workStatus before acting (so a re-entrant
  // invalidateRepeater() call from inside resolveFlaggedRepeater - it
  // found a genuine change - schedules cleanly against a null status,
  // rather than finding one already set and silently no-opping).
  function processRepeater(repeater) {
    if (repeater.workStatus === 'invalid') {
      repeater.workStatus = null;
      repeater.refresh();
    } else if (repeater.workStatus === 'flagged') {
      repeater.workStatus = null;
      resolveFlaggedRepeater(repeater);
    }
  }

  // Bring a repeater up to date right now, if it has pending work (invalid
  // or flagged), instead of waiting for the scheduler to reach it - the
  // repeater's refresh is simply pushed onto the context stack above
  // whatever is running, and control returns here when it's done. For
  // pulling a fresh result out of an {independent: true} repeater from
  // inside some other pipeline's run (e.g. a component's render reading
  // what its build repeater produced). A no-op for an up-to-date or
  // retracted repeater. Its pipeline may still be sitting in the work
  // queue afterwards; draining it later finds nothing left to do there.
  //
  // A pull is a hand-over point, the same as a child boundary: whatever
  // the running partial rewrote so far has to be settled first (see
  // finalizeTouchedStaleWritings() - a rewrite of an existing writing only
  // notifies its readers when the partial closes). Otherwise a creator that
  // writes an input and then pulls would find the repeater reading that
  // input not yet invalidated, get its stale result, and have to rerun
  // once more when its own partial finally closes.
  function refreshIfNeeded(repeater) {
    if (repeater.retracted) return repeater;
    if (state.context !== null && state.context.type === "partial") {
      finalizeTouchedStaleWritings(state.context);
    }
    processRepeater(repeater);
    return repeater;
  }

  // flush(): called right after every processRepeater() - not mid-refresh,
  // even one that itself recursively revalidates whole subtrees of
  // children; that's never interrupted - to notice a wave retreat and, if
  // it actually reached back past the pipeline currently being drained,
  // hand that pipeline back in a fresh, resumable state rather than
  // continuing to drain it against what's now a stale premise.
  //
  // Nothing here presumes anything in this pipeline was actually wrong -
  // only that some earlier-level work needs to run first. Whatever that
  // rerun changes will mark exactly what needs attention through the
  // ordinary invalidation/migration/flagging path, same as ever; this
  // pipeline's own already-completed work is left untouched, not
  // discarded. sortedQueue/parkedRepeaters already hold exactly the repeaters
  // known to need it, so folding parkedRepeaters into sortedQueue and handing the
  // whole pipeline back - at the front of its own level's bucket, so it
  // resumes before anything else waiting there - is all that's needed.
  //
  // While draining pipeline at time L, workQueueTimeLock sits at L - 1 as
  // a matter of course (see findNextPipeline() - it never locks the level
  // it hands back). So "did the wave actually retreat past this
  // pipeline", not merely "is the lock currently behind it" (always true,
  // harmlessly), is workQueueTimeLock < chainHead.time - 1.
  function checkWaveRetreat(chainHead) {
    if (!state.waveRetreated) return false;
    state.waveRetreated = false;
    if (state.workQueueTimeLock >= chainHead.time - 1) return false;
    chainHead.parkedRepeaters.forEach((r) => sortedQueueInsert(chainHead.sortedQueue, r));
    chainHead.parkedRepeaters = [];
    chainHead.wavefront = null;
    state.activePipeline = null;
    prependToLevelList(chainHead, chainHead.time, 'active');
    chainHead.queueMembership = 'active';
    return true;
  }

  // Drain the pipeline currently sitting in state.activePipeline (see
  // findNextPipeline(), which extracts it from its outer bucket before
  // handing it over): the root repeater first, unconditionally and
  // directly - nothing can have an earlier position than the thing that
  // created everything else in its own tree, so there's no need to pay
  // for a sortedQueue comparison to know it goes first - then the sortedQueue itself,
  // strictly in position order, advancing chainHead.wavefront as it goes
  // so scheduleWork() can correctly tell newly-arising work apart into
  // "ahead, process it this wave" vs "behind, park it for the next".
  function drainActivePipeline() {
    const chainHead = state.activePipeline;
    chainHead.wavefront = null;
    const root = chainHead.rootRepeater;

    // A loop, not a single check: resolving a flagged root can itself
    // turn up a genuine change, which calls invalidateRepeater() (from
    // inside resolveFlaggedRepeater) and sets workStatus back to
    // 'invalid' - that still has to actually run this session, not just
    // get left set and parked for yet another wave. wavefront is
    // deliberately left untouched here (not reset to reflect the root) -
    // the root is always position-zero, so it never advances the
    // wavefront; only real sortedQueue items do, below.
    //
    // Cleared up front as well as inside the loop: the root may have been
    // brought up to date out of band (refreshIfNeeded()) after its
    // pipeline was queued, leaving nothing for the loop to do - and a
    // root still marked as sitting in a time bucket would be ignored by
    // every later scheduleWork() for good.
    root.inATimeBucket = false;
    while (root.workStatus !== null) {
      root.inATimeBucket = false;
      processRepeater(root);
      if (checkWaveRetreat(chainHead)) return;
    }

    while (chainHead.sortedQueue.length > 0) {
      const repeater = sortedQueuePopMin(chainHead.sortedQueue);
      repeater.inSortedQueue = false;
      if (repeater.retracted) continue; // gone since it was queued
      if (repeater.workStatus === null) continue; // the lazy-pruning discard - an ancestor's own refresh already reached and handled it
      chainHead.wavefront = repeater.firstPartial;
      const wasFlagged = repeater.workStatus === 'flagged';
      processRepeater(repeater);
      if (checkWaveRetreat(chainHead)) return;
      // A flag that resolved to a real change: the wavefront is right
      // here, so it runs now, in this wave - not parked for the next one
      // (scheduleWork() parks what's at the wavefront), by which time the
      // readers after it would already have been checked against what
      // it's about to change. Its parked entry is discarded when popped,
      // its workStatus null by then. The root's own loop above does the
      // same for the root.
      if (wasFlagged && repeater.workStatus === 'invalid' && !repeater.retracted) {
        processRepeater(repeater);
        if (checkWaveRetreat(chainHead)) return;
      }
    }

    state.activePipeline = null;
    // Whatever's still pending - root re-flagged/re-invalidated mid-drain
    // (a back-reference targeting the root itself, which never goes
    // through parkedRepeaters - see scheduleWork()'s own root branch), or
    // genuine parkedRepeaters content - means this pipeline isn't done for
    // this wave; park it (unconditionally - not ensurePipelineActiveOrParked's
    // lock-relative decision, which would be wrong here: this pipeline's
    // own level is still the current, not-yet-locked one, so that
    // function would put it right back in `active`, findable again within
    // the very same wave).
    const rootStillPending = root.workStatus !== null;
    if (chainHead.parkedRepeaters.length > 0 || rootStillPending) {
      appendToLevelList(chainHead, chainHead.time, 'parked');
      chainHead.queueMembership = 'parked';
    }
  }

  // Whether any pipeline, at any level, has anything pending at all -
  // active or merely parked. Used only to decide whether
  // refreshAllDirtyRepeaters() has anything to do in the first place.
  function anyWorkQueued() {
    return state.workQueue.some((levelBuckets) => levelBuckets.active.first !== null || levelBuckets.parked.first !== null);
  }

  // Find the next pipeline to drain: the earliest still-unlocked level
  // with anything actionable, FIFO within that level - locking levels as
  // it passes them, exactly like the old firstDirtyRepeater() did.
  // Reaching the end with nothing actionable doesn't necessarily mean
  // idle, though - some levels may hold parked-only pipelines (their own
  // sortedQueue emptied this wave, but parkedRepeaters didn't) - so before giving
  // up, fold every one of those back into action (parkedRepeaters -> sortedQueue,
  // moved from parked into active) and start a fresh wave
  // (workQueueTimeLock reset to -1) if that produced anything. Only once
  // that turns up nothing either is this genuinely idle.
  function findNextPipeline() {
    let level = state.workQueueTimeLock + 1;
    while (level < state.workQueue.length) {
      if (state.workQueue[level].active.first !== null) {
        return state.workQueue[level].active.first;
      }
      state.workQueueTimeLock = level;
      level++;
    }

    let foldedAny = false;
    for (let l = 0; l < state.workQueue.length; l++) {
      let node = state.workQueue[l].parked.first;
      while (node !== null) {
        const next = node.nextQueued;
        unlinkFromLevelList(node, l, 'parked');
        node.parkedRepeaters.forEach((r) => sortedQueueInsert(node.sortedQueue, r));
        node.parkedRepeaters = [];
        appendToLevelList(node, l, 'active');
        node.queueMembership = 'active';
        foldedAny = true;
        node = next;
      }
    }
    if (foldedAny) {
      state.workQueueTimeLock = -1;
      return findNextPipeline();
    }
    return null;
  }

  function refreshAllDirtyRepeaters() {
    if (state.postponeRefreshRepeaters === 0) {
      if (!state.refreshingAllDirtyRepeaters) {
        if (anyWorkQueued()) {
          state.refreshingAllDirtyRepeaters = true;
          let chainHead;
          try {
            while ((chainHead = findNextPipeline()) !== null) {
              unlinkFromLevelList(chainHead, chainHead.time, 'active');
              chainHead.queueMembership = null;
              state.activePipeline = chainHead;
              drainActivePipeline();
            }
          } catch (error) {
            // A repeater threw. The error is its caller's - but the
            // scheduler must go on working: left marked as refreshing,
            // nothing would ever be refreshed again. The pipeline it was
            // draining goes back to the front of its level, with whatever
            // it still had to do; the repeater that threw is off the queue
            // until something invalidates it again.
            const interrupted = state.activePipeline;
            state.activePipeline = null;
            if (interrupted !== null && interrupted.queueMembership === null
              && (interrupted.sortedQueue.length > 0 || interrupted.parkedRepeaters.length > 0 || interrupted.rootRepeater.workStatus !== null)) {
              prependToLevelList(interrupted, interrupted.time, 'active');
              interrupted.queueMembership = 'active';
            }
            state.refreshingAllDirtyRepeaters = false;
            throw error;
          }
          // Genuinely idle - nothing left anywhere, active or parked (see
          // findNextPipeline()). Without this, the lock would stay
          // wherever it last advanced to, and a later, completely fresh
          // invalidation at an earlier level would be wrongly treated as
          // "already passed" (wantParked) by ensurePipelineActiveOrParked
          // - found while working through when a flush() retreat is even
          // real vs. just the ordinary L-1 resting position.
          state.workQueueTimeLock = -1;
          state.refreshingAllDirtyRepeaters = false;
        }
        // At rest only - not from inside a repeater still running (an
        // invalidation settled at one of its partial boundaries, say).
        if (!state.refreshingAllDirtyRepeaters && state.context === null) flushArrayMirrors();
        settleTransaction();
      }
    }
  }

  /***************************************************************
   *
   *  Debugging
   *
   ***************************************************************/
   
  function log(entity, pattern) {
    withoutRecording(() => {
      usedObjectlog.log(entity, pattern);
    });
  }
  
  function logGroup(entity, pattern) {
    withoutRecording(() => {
      usedObjectlog.group(entity, pattern);
    });
  } 
  
  function logUngroup() {
    usedObjectlog.groupEnd(); 
  } 

  function logToString(entity, pattern) {
    return withoutRecording(() => usedObjectlog.logToString(entity, pattern));
  }


  /************************************************************************
   *
   *  Return world
   *
   ************************************************************************/

  return world;
}
  
let worlds = {};

export function getWorld(configuration) {
  if(!configuration) configuration = {};
  configuration = {...defaultConfiguration, ...configuration};
  const signature = configSignature(configuration);
  
  if (typeof(worlds[signature]) === 'undefined') {
    worlds[signature] = createWorld(configuration);
  }
  return worlds[signature];
}

export default getWorld;