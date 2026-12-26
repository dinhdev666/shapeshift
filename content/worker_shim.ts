// Worker-realm bootstrap: repeats the spoofed navigator persona so that worker
// realms report the same hardwareConcurrency / deviceMemory / platform as the
// page world. Loaded in the MAIN world before page_world_injector.js, so the
// builder is available as globalThis.ssBuildWorkerShim.
//
// P4: this template was previously an inline array of joined strings buried in
// the middle of the 2700-line page_world_injector.js IIFE. Extracting it into
// its own file makes it lintable, reviewable, and — crucially — testable by
// test.ts (which can load this script and call ssBuildWorkerShim directly).
(function () {
  // The shim source is built with explicit concatenation (not JSON.stringify of
  // the whole template) so that every defineProperty call is visible to
  // ESLint and review. `P` is the persona, injected as a JSON literal.
  function buildWorkerShim(persona) {
    var pJson = JSON.stringify(persona || {});
    var lines = [
      '(function(){',
      '  var P=' + pJson + ';',
      // SHAPE-06: these seven accessors used to be defined on the navigator
      // INSTANCE. A real worker realm keeps them on `WorkerNavigator.prototype`
      // and the instance owns nothing, so `Object.getOwnPropertyNames(navigator)`
      // returned seven names where native returns none - a one-round-trip
      // detector - and because the shadows were `configurable`,
      // `delete navigator.userAgent` restored the host's REAL user agent,
      // undoing the B5 fix below. Resolve the prototype once and define there.
      '  var N=Object.getPrototypeOf(navigator)||navigator;',
      // PERSONA CONTRACT: the persona carries exactly the surfaces the page
      // actually spoofs, and this realm mirrors exactly those - nothing more.
      // Gating each shadow on a usable value is what stops a build where the
      // page leaves a surface native (enableUserAgentProtection defaults off)
      // from making the worker answer `undefined` where its own page answers the
      // host value: a one-round-trip contradiction, and a loud one. The gate
      // tests a non-empty string or a non-empty array, so `{}.userAgent` is
      // falsy (native accessor stays) while a zero core count is still a value.
      '  var okv=function(v){return typeof v==="string"?v.length>0:Array.isArray(v)?v.length>0:false;};',
      // Each surface is defined through the same helper, and the helper's first
      // parameter is the navigator prototype (`N`), so every surface this shim
      // may shadow still appears as one `Object.defineProperty(N,"key", ...)`
      // site and the list stays greppable. The helper returns before defining
      // anything when the gate produced `undefined`, which is what leaves the
      // NATIVE accessor in place for a surface the persona does not carry
      // (`enableUserAgentProtection` can ship off): answering `undefined` in the
      // worker while its own page answers the host value would be a
      // one-round-trip contradiction, and a loud one.
      // P2 (native shape): the installed getter is built from ACCESSOR SHORTHAND,
      // so it has no own `prototype` and is not constructible. A `function`
      // expression cannot be made to match - its own `prototype` is
      // non-configurable - and one loop over
      // `Object.getOwnPropertyNames(Object.getPrototypeOf(navigator))` answered
      // 'hooked' for every accessor this shim installed, inside the realm a bot
      // check reaches in one round trip. The thunk passed in is not page-visible:
      // only `mkget`'s result is ever installed.
      // The enumerable flag is copied off the live descriptor for the same reason
      // the MAIN world copies it: WorkerNavigator's accessors ARE enumerable, so
      // redefining them as non-enumerable removes names from
      // `Object.keys(WorkerNavigator.prototype)` that a real worker reports.
      // BUG-07: the accessor labels live in the realm's toString guard, so the
      // three declarations they need are hoisted ABOVE `mkget`/`shadow`. The
      // guard used to know only the functions passed to `labs.set`, and the
      // getter `shadow` installed was never one of them - so a worker running
      // `String(Object.getOwnPropertyDescriptor(Object.getPrototypeOf(navigator),
      // 'userAgent').get)` was answered `get [k](){return read();}` where native
      // answers `function get userAgent() { [native code] }`. This file's own
      // comments require both the shape AND the source to look native.
      // `nts` is still captured before anything is patched, and `nativeText`
      // takes the whole `get <name>` label so the accessor form is expressible
      // with the same helper.
      '  var nts=Function.prototype.toString;',
      '  var labs=new WeakMap();',
      '  function nativeText(k){return "function "+k+"() { [native code] }";}',
      '  var mkget=function(k,read){var h={get [k](){return read();}};return Object.getOwnPropertyDescriptor(h,k).get;};',
      // BUG-07: the installed getter is labelled in the SAME try as its
      // defineProperty, so a getter the engine refused is never registered.
      '  var shadow=function(N,k,v){if(v===undefined)return;try{var d=Object.getOwnPropertyDescriptor(N,k);var g=mkget(k,function(){return typeof v==="function"?v():v;});Object.defineProperty(N,k,{get:g,enumerable:d?d.enumerable===true:false,configurable:true});labs.set(g,nativeText("get "+k));}catch(e){}};',
      '  var oPlatform=okv(P.platform)?P.platform:undefined;',
      '  var oUserAgent=okv(P.userAgent)?P.userAgent:undefined;',
      '  var oAppVersion=okv(P.appVersion)?P.appVersion:undefined;',
      '  var oLanguage=okv(P.language)?P.language:undefined;',
      // R3-06: the native accessor hands back ONE frozen array - stable
      // identity, `Object.isFrozen` true, `push` throws. A fresh mutable copy
      // per read was three one-line tells.
      '  var oLanguages=okv(P.languages)?Object.freeze(P.languages.slice()):undefined;',
      // These two went through their own `Object.defineProperty` and kept the
      // `function` expression shape the helper above no longer produces; they are
      // routed through the same helper now, so the shape rule has one home.
      '  shadow(N,"hardwareConcurrency",typeof P.hardwareConcurrency==="number"?P.hardwareConcurrency:undefined);',
      '  shadow(N,"deviceMemory",typeof P.deviceMemory==="number"?P.deviceMemory:undefined);',
      // B5: the realm used to keep the HOST user agent and language list, so
      // `new Worker(blob(["postMessage(navigator.userAgent)"]))` answered with
      // the real UA while the page reported the persona - a one-round-trip
      // oracle that contradicted the whole point of this shim.
      '  shadow(N,"platform",oPlatform);',
      '  shadow(N,"userAgent",oUserAgent);',
      '  shadow(N,"appVersion",oAppVersion);',
      '  shadow(N,"language",oLanguage);',
      '  shadow(N,"languages",oLanguages);',
      // GAP-70: the worker used to answer the host's real locale and time zone
      // while the page answered the persona - a one-round-trip oracle in two
      // lines (`postMessage(navigator.language)` / `Intl.DateTimeFormat().resolvedOptions().timeZone`
      // from inside the worker). The persona carries the locale, the zone and
      // the long zone label the Date hook substitutes, so the worker answers
      // exactly what the page advertises.
      //
      // PROP-05: that information reaches the realm through `P` ONLY. It used
      // to be published as three more navigator accessors - `locale`,
      // `timeZone`, `zoneLabel` - and WorkerNavigator has none of them, so
      // `Object.getOwnPropertyNames(Object.getPrototypeOf(navigator))` came back
      // with three names no browser defines: a complete extension detector for
      // one line of worker code. An invented property is worse than a missing
      // one. `navigator.language` already carries the locale, the Date patches
      // below carry the label, and nothing in a worker realm answers a
      // `timeZone`, natively or here.
      //
      // PROP-05 (second half): the two Date patches below leaked their own body
      // through `Function.prototype.toString`, so `String(Date.prototype.toString)`
      // - on an object every realm exposes - returned the replacement source,
      // the persona substitution and the `P.zoneLabel` read. The realm now
      // installs the same identity guard the MAIN world uses: capture the real
      // `toString` BEFORE anything is patched, label each replacement with the
      // native text it impersonates, and answer that text when the guard
      // recognises the function. `toString` itself is the third label, or the
      // guard would name itself.
      '  var dp=Date.prototype;',
      // SHAPE-07: every replacement in this realm used to be a `function`
      // expression, and a function expression owns a non-configurable
      // `prototype`. Native WebIDL operations and accessors are not
      // constructors, so `Object.prototype.hasOwnProperty.call(fn,"prototype")`
      // is true here and false natively - one probe, `"prototype" in
      // Function.prototype.toString`, and the whole realm is exposed.
      // `delete fn.prototype` cannot repair it (the property is
      // non-configurable), so each replacement is built with METHOD SHORTHAND,
      // whose function has no own `prototype` and is not constructible, and each
      // accessor with ACCESSOR SHORTHAND. Method shorthand still binds `this`
      // dynamically, which is what every one of these replacements relies on.
      // The live `.name` is copied from the member being replaced.
      '  var ghold={["toString"](){var s=labs.get(this);return s!==undefined?s:nts.call(this);}};',
      '  var guard=ghold.toString;',
      '  labs.set(guard,nativeText("toString"));',
      // Both members take the same substitution, so both are built the same way.
      // The descriptor flags are copied from the one being replaced rather than
      // written from memory: `Date.prototype.toString` is writable and
      // configurable but NOT enumerable, and a literal `enumerable:true` here
      // would put it in `for (var k in new Date())` where native has nothing.
      '  function patchDateMember(k){',
      '    var orig=dp[k];',
      '    var desc=Object.getOwnPropertyDescriptor(dp,k)||{};',
      '    if(typeof orig!=="function")return;',
      '    var body={};',
      // IMPROVEMENTS-M5: the `if(!lab)lab=P.zoneLabel;` fallback used to stand
      // in for an offset the persona has no label for, which the page answers by
      // leaving the text alone (an ICU long name can be offset-only, e.g. a
      // Ramadan date in Africa/Casablanca) - so the two realms printed different
      // strings for the same date. Both now substitute only when a label exists.
      '    Object.assign(body,{["_"](){var t=orig.call(this);var lab=P.zoneLabels?P.zoneLabels[String(this.getTimezoneOffset())]:undefined;return typeof t==="string"&&lab?t.replace(/\\([^()]*\\)\\s*$/,"("+lab+")"):t;}});',
      '    var fn=body._;',
      '    try{Object.defineProperty(fn,"name",{value:k,configurable:true});}catch(e){}',
      '    try{Object.defineProperty(dp,k,{value:fn,writable:desc.writable!==false,enumerable:desc.enumerable===true,configurable:desc.configurable!==false});}catch(e){}',
      '    labs.set(fn,nativeText(k));',
      '  }',
      '  patchDateMember("toString");',
      '  patchDateMember("toTimeString");',
      // IMP-05: the label depends on the DATE (standard vs daylight), so the
      // persona ships one label per UTC offset and the substitution picks by the
      // date's offset - the same rule the page's Date hook follows. Shipping a
      // single "label for now" made `new Date(0).toString()` disagree with the
      // page for half of every year.
      // IMP-04: `Intl` was never patched here at all. The GAP-70 comment above
      // names `Intl.DateTimeFormat().resolvedOptions().timeZone` as the probe
      // this shim closes, and only the `navigator.language` half was closed: from
      // inside a worker the host's real zone and locale were one call away, and
      // the realm contradicted its own navigator. Override the reported triple on
      // every Intl constructor that exposes it; formatting stays on the host
      // zone, which is offset-identical to the persona by construction.
      '  var IC=["DateTimeFormat","NumberFormat","Collator","PluralRules","RelativeTimeFormat","ListFormat","DisplayNames","Segmenter"];',
      // R3-02: the realm's own defaults, read from the UNPATCHED natives. A
      // request that names a locale or a zone resolves to these, so they are the
      // value that means "the caller named nothing" - the same marker the MAIN
      // world reads (`hostZone` / `hostLocale` in page_world_injector.js). Without
      // them this loop rewrote a request that named one, so inside one realm
      // `new Intl.DateTimeFormat("en-GB",{timeZone:"Europe/Paris"}).resolvedOptions()
      // .timeZone` answered the persona zone while `.format()` still printed Paris.
      '  var iHost={locale:null,timeZone:null};',
      '  try{iHost.locale=new Intl.DateTimeFormat().resolvedOptions().locale||null;iHost.timeZone=new Intl.DateTimeFormat().resolvedOptions().timeZone||null;}catch(e){}',
      // BUG-17: "explicit argument equals the host default" is NOT "no
      // argument". Each instance records whether its locale / timeZone /
      // calendar / numberingSystem was actually supplied, so resolvedOptions
      // never rewrites an explicit host-default request while formatting keeps
      // honouring it. Instances that did not come through the wrappers below
      // have no record and are left untouched.
      '  var iMeta=(typeof WeakMap==="function")?new WeakMap():null;',
      '  for(var ci=0;ci<IC.length;ci++){',
      '    var ICtor=(typeof Intl!=="undefined")?Intl[IC[ci]]:null;',
      '    var ipr=ICtor&&ICtor.prototype;',
      '    if(!ipr||typeof ipr.resolvedOptions!=="function")continue;',
      '    (function(proto){',
      '      var iorig=proto.resolvedOptions;',
      '      var ihold={["resolvedOptions"](){',
      '        var o=iorig.call(this);',
      '        var m=iMeta&&this!==null&&(typeof this==="object"||typeof this==="function")?iMeta.get(this):undefined;',
      '        try{',
      '          if(m&&!m.locale&&P.locale&&(!o.locale||o.locale===iHost.locale))o.locale=P.locale;',
      '          if(m&&!m.timeZone&&P.timeZone&&"timeZone" in o&&(!o.timeZone||o.timeZone===iHost.timeZone))o.timeZone=P.timeZone;',
      '        }catch(e){}',
      '        return o;',
      '      }};',
      '      var ires=ihold.resolvedOptions;',
      '      try{Object.defineProperty(ires,"name",{value:"resolvedOptions",configurable:true});}catch(e){}',
      '      var idesc=Object.getOwnPropertyDescriptor(proto,"resolvedOptions")||{};',
      '      try{Object.defineProperty(proto,"resolvedOptions",{value:ires,writable:idesc.writable!==false,enumerable:idesc.enumerable===true,configurable:idesc.configurable!==false});}catch(e){}',
      '      labs.set(ires,nativeText("resolvedOptions"));',
      '    })(ipr);',
      '  }',
      // IMPROVEMENTS-M3: `resolvedOptions` was the only half of ORACLE-03 closed
      // here. The eight constructors still defaulted their `locales` argument to
      // the HOST locale, and `Number.prototype.toLocaleString` /
      // `String.prototype.toLocale*` / the Date `toLocale*` trio were untouched -
      // so inside a worker `new Intl.NumberFormat().format(1234.5)` contradicted
      // `new Intl.NumberFormat().resolvedOptions().locale` in the same realm, and
      // `(1234.5).toLocaleString()` answered in the host locale beside it. The
      // page world closed both halves in IMP-12; this is the same pair.
      //
      // The constructors are replaced the same way the page world replaces them
      // (IMP-12 / M1): a function whose `prototype`, `name` and `length` are the
      // native ones, whose [[Prototype]] is left at Function.prototype, and whose
      // source text the identity guard answers with the native text. A `Proxy`
      // was tried first and rejected - `String(proxy)` prints an ANONYMOUS
      // `function () { [native code] }`, which is itself a tell.
      // BUG-17: the zone has to be mirrored even when the language surface is
      // off (`shuffleLanguages` ships false). The constructors are wrapped when
      // EITHER persona field is available; only the built-in formatting methods
      // below require a persona locale.
      '  if(P.locale||P.timeZone){',
      '    for(var cj=0;cj<IC.length;cj++){',
      '      var CN=IC[cj];',
      '      var CO=(typeof Intl!=="undefined")?Intl[CN]:null;',
      '      if(typeof CO!=="function")continue;',
      '      (function(name,orig){',
      '        var cwrap=function(locales,options){',
      // BUG-17: `null` is an EXPLICIT (invalid) request, not "no argument" -
      // the native constructor throws TypeError. Only an omitted/undefined or
      // empty-list locale asks for the default that is being substituted.
      '          var usesDefault=arguments.length===0||locales===undefined||(Array.isArray(locales)&&locales.length===0);',
      // BUG-17: track what the caller actually supplied. Only a genuinely
      // unspecified locale is replaced with the persona locale; an explicit
      // locale equal to the host default (e.g. "en-US") is passed through so
      // formatting and resolvedOptions agree. The same flag is recorded for
      // options.timeZone/calendar/numberingSystem: explicit choices are never
      // reported as persona defaults.
      '          var opts=(options!==null&&typeof options==="object")?options:null;',
      '          var explicit={locale:!usesDefault,timeZone:!!(opts&&opts.timeZone!==undefined),calendar:!!(opts&&opts.calendar!==undefined),numberingSystem:!!(opts&&opts.numberingSystem!==undefined)};',
      '          var args=usesDefault?(P.locale?(arguments.length<2?[P.locale]:[P.locale,options]):Array.prototype.slice.call(arguments)):[locales,options];',
      // BUG-17: `new orig(...)` dropped new.target, so `class X extends
      // Intl.NumberFormat {}` returned a base-realm object instead of an X.
      // Reflect.construct preserves the caller's new.target (or the native
      // constructor for a plain call without `new`).
      '          var target=(typeof new.target==="function")?new.target:orig;',
      '          var inst=Reflect.construct(orig,args,target);',
      '          if(iMeta){try{iMeta.set(inst,explicit);}catch(e){}}',
      '          return inst;',
      '        };',
      // IMPROVEMENTS-M3: a native constructor's own `prototype` is non-writable,
      // while a `function`'s is writable, so the assignment above left a one-line
      // tell. `writable` may be flipped to false even though the property is
      // non-configurable: only the value and `configurable` are fixed.
      '        try{cwrap.prototype=orig.prototype;}catch(e){}',
      '        try{Object.defineProperty(cwrap,"prototype",{value:orig.prototype,writable:false,enumerable:false,configurable:false});}catch(e){}',
      '        try{Object.defineProperty(cwrap,"name",{value:name,configurable:true});}catch(e){}',
      '        try{Object.defineProperty(cwrap,"length",{value:orig.length,configurable:true});}catch(e){}',
      '        try{Object.defineProperty(cwrap,"supportedLocalesOf",{value:orig.supportedLocalesOf,writable:true,enumerable:false,configurable:true});}catch(e){}',
      '        try{Object.defineProperty(orig.prototype,"constructor",{value:cwrap,writable:true,enumerable:false,configurable:true});}catch(e){}',
      '        labs.set(cwrap,nativeText(name));',
      '        try{Intl[name]=cwrap;}catch(e){}',
      '      })(CN,CO);',
      '    }',
      // An explicit locale from the worker is honoured; only "give me the
      // default" is answered with the persona's. Each wrapper declares the arity
      // the native member has (`localeCompare` 1, the rest 0) and reads the value
      // off `arguments`, because an arity is a fingerprint (GAP-48).
      '    if(P.locale){',
      '    var LBM=[[Number.prototype,"toLocaleString",0],[typeof BigInt!=="undefined"?BigInt.prototype:null,"toLocaleString",0],[String.prototype,"localeCompare",1],[String.prototype,"toLocaleUpperCase",0],[String.prototype,"toLocaleLowerCase",0],[dp,"toLocaleString",0],[dp,"toLocaleDateString",0],[dp,"toLocaleTimeString",0]];',
      '    for(var lj=0;lj<LBM.length;lj++){',
      '      var LP=LBM[lj][0],LM=LP?LBM[lj][1]:null,LA=LBM[lj][2];',
      '      if(!LP||typeof LP[LM]!=="function")continue;',
      '      (function(proto,name,arity){',
      '        var lorig=proto[name];',
      '        var lhold=arity===1?{["localeCompare"](_l){var a=Array.prototype.slice.call(arguments);if(a[0]===undefined)a[0]=P.locale;return lorig.apply(this,a);}}:{["_"](){var a=Array.prototype.slice.call(arguments);if(a[0]===undefined)a[0]=P.locale;return lorig.apply(this,a);}};',
      '        var lfn=arity===1?lhold.localeCompare:lhold._;',
      '        try{Object.defineProperty(lfn,"name",{value:name,configurable:true});}catch(e){}',
      '        var ldesc=Object.getOwnPropertyDescriptor(proto,name)||{};',
      '        try{Object.defineProperty(proto,name,{value:lfn,writable:ldesc.writable!==false,enumerable:ldesc.enumerable===true,configurable:ldesc.configurable!==false});}catch(e){}',
      '        labs.set(lfn,nativeText(name));',
      '      })(LP,LM,LA);',
      '    }',
      '    }',
      '  }',
      // IMP-06: WorkerNavigator exposes `userAgentData`, and this shim shadowed
      // every textual identity member except that one, so a worker reported the
      // host's real client hints beside the persona UA the shim had just set.
      // Shadow instead of inventing: the name already exists natively.
      '  var ublock=function(){',
      '    if(!P.userAgentData)return;',
      // BUG-10: the dictionary used to be the REAL one with a handful of fields
      // overwritten, so `getHighEntropyValues(["architecture","bitness","wow64",
      // "model"])` answered the WORKER HOST's machine from inside a realm that
      // reported a different platform. Derived from the persona platform
      // instead, and `model` is dropped: a desktop Chrome does not answer it.
      // This mirrors the same rule in content/page_world_injector.js.
      // BUG-30: the worker realm derives the architecture and full version from
      // the same persona record the page uses. A blanket x86 answer contradicted
      // an Apple-silicon GPU persona, and leaving the host `uaFullVersion` in
      // the copied dictionary leaked the real browser build through a worker.
      '    var uPersonaHints=function(out,hints){out.architecture=String(P.userAgentData.architecture||"x86");out.bitness=String(P.userAgentData.bitness||"64");out.wow64=false;out.model="";var want=false;if(hints)for(var hi=0;hi<hints.length;hi++)if(String(hints[hi])==="uaFullVersion")want=true;if(want)out.uaFullVersion=P.userAgentData.uaFullVersion?String(P.userAgentData.uaFullVersion):"";};',
      '    var ub=Object.freeze(P.userAgentData.brands.map(function(b){return{brand:String(b.brand),version:String(b.version)};}));',
      '    var ureal=null;',
      '    try{ureal=navigator.userAgentData;}catch(e){}',
      '    var uhold={["getHighEntropyValues"](hints){',
      '      var base=(ureal&&typeof ureal.getHighEntropyValues==="function")?ureal.getHighEntropyValues(hints):Promise.resolve({});',
      '      return base.then(function(v){',
      '        var out={};for(var k in v)out[k]=v[k];',
      '        uPersonaHints(out,hints);',
      '        out.brands=ub;',
      '        out.platform=String(P.userAgentData.platform);',
      '        out.mobile=!!P.userAgentData.mobile;',
      '        if(P.userAgentData.platformVersion)out.platformVersion=String(P.userAgentData.platformVersion);',
      '        if(P.userAgentData.fullVersionList)out.fullVersionList=P.userAgentData.fullVersionList;',
      '        return out;',
      '      });',
      '    }};',
      '    var uget=uhold.getHighEntropyValues;',
      // ACCESSOR SHORTHAND: `{ get k(){} }` is a getter, not a constructor, so
      // its own-property list is `["length","name"]` like the native accessor.
      // A reference through `.k` would CALL the getter here, so the getter is
      // taken off the descriptor before it is installed.
      // IMPROVEMENTS-H2: the accessor used to build a FRESH object literal on
      // every read, so `navigator.userAgentData === navigator.userAgentData`
      // was false inside a worker where it is true in a clean realm - a
      // one-line oracle, and the exact bug the page world fixed in IMP-18 by
      // hoisting the proxy. The object is built once and returned by reference.
      // IMPROVEMENTS-M2: the page also overrides `platformVersion` and
      // `fullVersionList`; copying only the real ones made a worker answer a
      // different platform beside an identical brand list.
      // R3-07: a plain object literal is not a `NavigatorUAData`. Measured
      // against a clean realm: `instanceof NavigatorUAData` was false, the
      // prototype identity was false, `Object.keys()` listed five own members
      // where the native object owns none, and `typeof toJSON` was undefined.
      // Mirror the page world (IMP-18): proxy the realm's REAL object and hoist
      // the members that carry the persona, so `instanceof`, the prototype, the
      // empty own-property list and the stable member identities are the
      // native ones. `toJSON` has to be hoisted too, because the prototype's
      // native one reads internal slots and would answer the host's real hints.
      '    var utoj={["toJSON"](){',
      '      var base=(ureal&&typeof ureal.toJSON==="function")?ureal.toJSON():{};',
      '      var out={};for(var k in base)out[k]=base[k];',
      '      uPersonaHints(out);',
      '      out.brands=ub;out.mobile=!!P.userAgentData.mobile;out.platform=String(P.userAgentData.platform);',
      '      if(P.userAgentData.platformVersion)out.platformVersion=String(P.userAgentData.platformVersion);',
      '      if(P.userAgentData.fullVersionList)out.fullVersionList=P.userAgentData.fullVersionList;',
      '      return out;',
      '    }};',
      '    var utojson=utoj.toJSON;',
      '    var uplain={brands:ub,mobile:!!P.userAgentData.mobile,platform:String(P.userAgentData.platform),getHighEntropyValues:uget,toJSON:utojson};',
      '    if(P.userAgentData.platformVersion)uplain.platformVersion=String(P.userAgentData.platformVersion);',
      '    if(P.userAgentData.fullVersionList)uplain.fullVersionList=P.userAgentData.fullVersionList;',
      '    var ubound=new Map();',
      '    var uobj=(ureal&&typeof Proxy==="function")?new Proxy(ureal,{',
      '      get:function(t,prop){',
      '        if(prop==="brands")return ub;',
      '        if(prop==="mobile")return !!P.userAgentData.mobile;',
      '        if(prop==="platform")return String(P.userAgentData.platform);',
      '        if(prop==="platformVersion"&&P.userAgentData.platformVersion)return String(P.userAgentData.platformVersion);',
      '        if(prop==="fullVersionList"&&P.userAgentData.fullVersionList)return P.userAgentData.fullVersionList;',
      '        if(prop==="getHighEntropyValues")return uget;',
      '        if(prop==="toJSON")return utojson;',
      '        var v=Reflect.get(t,prop,t);',
      '        if(typeof v!=="function")return v;',
      '        var b=ubound.get(prop);',
      '        if(!b){b=v.bind(t);ubound.set(prop,b);}',
      '        return b;',
      '      },',
      // The native object owns nothing, so the proxy reports nothing: this is
      // the half a plain object could not hide.
      '      ownKeys:function(){return [];}',
      '    }):uplain;',
      '    var uacc={get ["userAgentData"](){return uobj;}};',
      '    var ugetter=Object.getOwnPropertyDescriptor(uacc,"userAgentData").get;',
      '    try{Object.defineProperty(ugetter,"name",{value:"get userAgentData",configurable:true});}catch(e){}',
      '    labs.set(uget,nativeText("getHighEntropyValues"));',
      '    labs.set(utojson,nativeText("toJSON"));',
      '    labs.set(ugetter,"function get userAgentData() { [native code] }");',
      '    var udesc=Object.getOwnPropertyDescriptor(N,"userAgentData")||{};'
        + '    Object.defineProperty(N,"userAgentData",{get:ugetter,'
        + 'enumerable:udesc.enumerable===true,configurable:udesc.configurable!==false});',
      '  };',
      '  try{ublock();}catch(e){}',
      // Installed last: every replacement above is already labelled, and the
      // guard falls through to `nts` for everything the shim did not touch. Its
      // own descriptor is copied from the live one for the same reason as the two
      // above - a flag written from memory is how a shadowed native stops showing
      // up in `Object.keys` where the browser lists it.
      // F05: OffscreenCanvas in a worker mirrors the page's canvas noise, and
      // WebGL answers the same GPU profile the page uses.
      '  try{',
      '    var gpc=P.canvas,gwb=P.webgl;',
      '    function gfnv(st,v){var h=st>>>0;v=String(v);for(var i=0;i<v.length;i++){h^=v.charCodeAt(i);h=Math.imul(h,0x01000193);h>>>=0;}return h>>>0;}',
      '    function glb(x){x=x|0;x=Math.imul(x^(x>>>16),0x45d9f3b);x=Math.imul(x^(x>>>16),0x45d9f3b);return (x^(x>>>16))>>>0;}',
      '    var gtab=new Float64Array(256);',
      '    if(gpc){var gp=gfnv(0x811C9DC5,String(gpc.seed)+":");for(var gi=0;gi<256;gi++){gtab[gi]=((gfnv(gp,gi)/4294967296)-0.5)*gpc.strength;}}',
      '    function gnoise(data,x,y,w,cw){var rb=w*4,st=cw*4,rs=(y*cw+x)*4,col=0;for(var i=0;i<data.length;i+=4){var a=rs+col;data[i]+=gtab[glb(a)&255];data[i+1]+=gtab[glb(a+1)&255];data[i+2]+=gtab[glb(a+2)&255];col+=4;if(col>=rb){col=0;rs+=st;}}}',
      '    if(gpc&&typeof OffscreenCanvasRenderingContext2D!=="undefined"&&typeof OffscreenCanvas!=="undefined"){',
      '      var gorig=OffscreenCanvasRenderingContext2D.prototype.getImageData;',
      '      var g2d=function getImageData(x,y,w,h){var d=gorig.apply(this,arguments);gnoise(d.data,x,y,w,(this.canvas&&this.canvas.width)||w);return d;};',
      '      labs.set(g2d,nativeText("getImageData"));OffscreenCanvasRenderingContext2D.prototype.getImageData=g2d;',
      '      var gblob=OffscreenCanvas.prototype.convertToBlob;',
      '      var gblobNew=function convertToBlob(){',
      '        var src=this,target=src;',
      '        try{var sc=new OffscreenCanvas(src.width,src.height);var cx=sc.getContext("2d");if(cx&&typeof cx.drawImage==="function"){cx.drawImage(src,0,0);var img=gorig.call(cx,0,0,src.width,src.height);gnoise(img.data,0,0,src.width,src.width);cx.putImageData(img,0,0);target=sc;}}catch(e){}',
      '        return gblob.apply(target,arguments);',
      '      };',
      '      labs.set(gblobNew,nativeText("convertToBlob"));OffscreenCanvas.prototype.convertToBlob=gblobNew;',
      '    }',
      '    if(gwb){',
      '      var gvendor=gwb.vendor,grenderer=gwb.renderer,glimits=gwb.limits||{};',
      '      var gpatch=function(proto){',
      '        if(!proto||typeof proto.getParameter!=="function")return;',
      '        var gop=proto.getParameter;',
      '        var gnew=function getParameter(p){',
      '          if(p===0x1F00||p===0x9245)return gvendor;',
      '          if(p===0x1F01||p===0x9246)return grenderer;',
      '          if(Object.prototype.hasOwnProperty.call(glimits,p)){var lv=glimits[p];return Array.isArray(lv)?new Int32Array(lv):lv;}',
      '          return gop.apply(this,arguments);',
      '        };',
      '        labs.set(gnew,nativeText("getParameter"));proto.getParameter=gnew;',
      '      };',
      '      gpatch((typeof WebGLRenderingContext!=="undefined")?WebGLRenderingContext.prototype:null);',
      '      gpatch((typeof WebGL2RenderingContext!=="undefined")?WebGL2RenderingContext.prototype:null);',
      '    }',
      '  }catch(e){}',
      '  var ftsDesc=Object.getOwnPropertyDescriptor(Function.prototype,"toString")||{};',
      '  try{Object.defineProperty(Function.prototype,"toString",{value:guard,writable:ftsDesc.writable!==false,enumerable:ftsDesc.enumerable===true,configurable:ftsDesc.configurable!==false});}catch(e){}',
      '})();',
    ];
    return lines.join(String.fromCharCode(10));
  }

  // P1 (worklet clock): AudioWorkletGlobalScope.prototype.currentTime must NOT
  // be pinned — the shim only patches navigator properties because those are the
  // only fingerprint surfaces a worker realm exposes. An audio clock frozen to
  // `this.__ssTime || 0` is an oracle, not a protection.
  // Documented here so a reviewer cannot "fix" the shim to include it.
  var FORBIDDEN_KEYS = ['currentTime', '__ssTime', 'timing'];

  // Self-check: the shim must never patch the forbidden keys.
  function validateShim(source) {
    for (var i = 0; i < FORBIDDEN_KEYS.length; i++) {
      if (source.indexOf(FORBIDDEN_KEYS[i]) !== -1) {
        throw new Error('worker shim must not patch: ' + FORBIDDEN_KEYS[i]);
      }
    }
    return true;
  }

  // GAP-46 (challenge frame): page_world_injector.js deletes this global as soon
  // as it has built the worker source, but on an anti-bot challenge document the
  // ISOLATED bootstrap returns early and the injector never installs at all - so
  // the named, non-native `ssBuildWorkerShim` stayed on `window` in precisely
  // the frame where being invisible matters most. The lists below MIRROR
  // core/antibot.js (WIDGET_HOSTS / DOC_SELECTORS / ORCHESTRATE_SCRIPT_SELECTOR
  // / CHALLENGE_PATH_PREFIX), which is the source of truth; a parity assertion
  // in scripts/tests/antibot.ts fails if either list drifts. They are inline
  // because this is a MAIN-world content script and cannot import core/.
  // IP-11/IP-12: 14 entries, in core/antibot.js order. The three Turnstile
  // markup selectors are NOT challenge selectors any more (core reports them
  // separately as `widget-markup`, which never yields a challenge verdict), so
  // they are deliberately absent below.
  var CHALLENGE_WIDGET_HOSTS = [
    'challenges.cloudflare.com',
    'challenges.cloudflare-cn.com',
    'hcaptcha.com',
    'challenges.hcaptcha.com',
    'recaptcha.net',
    'recaptcha.google.com',
    'arkoselabs.com',
    'funcaptcha.com',
    'perimeterx.net',
    'px-cdn.net',
    'datadome.co',
    'kasada.io',
    'geetest.com',
    'altcha.org'
  ];
  // IP-12: a host that is only a widget host on one path. `www.google.com`
  // itself must stay protected, so it is NOT in the list above; only
  // `/recaptcha/` on it is a widget frame. Mirrors core PATH_WIDGET_HOSTS.
  var PATH_WIDGET_HOSTS = [
    { host: 'www.google.com', prefix: '/recaptcha/' }
  ];
  // The interstitial's own markers, then the orchestrator script. NOTE: the
  // last entry requires BOTH the `/cdn-cgi/challenge-platform/` path and
  // `/orchestrate/`, because a normal Cloudflare-protected page also carries a
  // `/cdn-cgi/challenge-platform/` snippet for JavaScript Detections (its path
  // is `/scripts/jsd/`, never `/orchestrate/`) - without both halves every
  // Cloudflare site would lose its protection for no reason.
  var CHALLENGE_SELECTORS = [
    '#challenge-form',
    '#challenge-stage',
    'script[src*="/cdn-cgi/challenge-platform/"][src*="/orchestrate/"]'
  ];
  var CHALLENGE_PATH_PREFIX = '/cdn-cgi/challenge-platform/';

  // Exact host or any subdomain of a listed host.
  function isChallengeHost(host) {
    var name = typeof host === 'string' ? host.toLowerCase() : '';
    if (!name) return false;
    for (var i = 0; i < CHALLENGE_WIDGET_HOSTS.length; i++) {
      var listed = CHALLENGE_WIDGET_HOSTS[i];
      if (name === listed || name.endsWith('.' + listed)) return true;
    }
    return false;
  }

  // IP-12: the path-scoped widget host. Only the listed host AND the listed
  // pathname prefix together count, so `www.google.com` keeps its protection
  // everywhere except its reCAPTCHA frame.
  function isPathWidgetFrame(loc) {
    if (!loc) return false;
    var name = typeof loc.hostname === 'string' ? loc.hostname.toLowerCase() : '';
    var path = typeof loc.pathname === 'string' ? loc.pathname : '';
    if (!name || !path) return false;
    for (var i = 0; i < PATH_WIDGET_HOSTS.length; i++) {
      var rule = PATH_WIDGET_HOSTS[i];
      if (name === rule.host || name.endsWith('.' + rule.host)) {
        if (path.indexOf(rule.prefix) === 0) return true;
      }
    }
    return false;
  }

  // True only on POSITIVE evidence, because the injector may still be waiting to
  // consume the global: it installs after an async salt read plus KDF, which can
  // be several hundred milliseconds, and deleting early would silently unprotect
  // the worker realm. A frame that matches nothing is left exactly as it is.
  //
  // `core/antibot.js` also treats a WIDGET ANCESTOR as a challenge signal. That
  // half is deliberately not mirrored: reading `location.ancestorOrigins` here
  // would add a new fingerprintable access to the MAIN world for a case the
  // frame's own host, path and markup already cover, and the conservative
  // failure mode is the safe one - a missed challenge frame keeps its builder,
  // which is the pre-existing behaviour, not a new leak.
  function isChallengeDocument() {
    try {
      var loc = globalThis.location || null;
      if (!loc) return false;
      if (isChallengeHost(loc.hostname)) return true;
      // IP-12: the path-scoped widget frame.
      if (isPathWidgetFrame(loc)) return true;
      // IP-01: anchored to the START of the pathname, exactly like
      // core/antibot.js (`indexOf(CHALLENGE_PATH_PREFIX) === 0`). A `!== -1`
      // test also matched a path that merely CONTAINS the prefix, so
      // `example.com/assets/cdn-cgi/...` was treated as a challenge frame and
      // lost its worker shim.
      if (typeof loc.pathname === 'string' && loc.pathname.indexOf(CHALLENGE_PATH_PREFIX) === 0) return true;
      if (typeof document === 'undefined' || !document || typeof document.querySelector !== 'function') return false;
      // B02: page-writable markup is never sufficient evidence on an ordinary
      // origin; only the verified widget host may confirm a challenge by DOM.
      var markupHost = String(loc.hostname || '').toLowerCase();
      if (markupHost !== 'challenges.cloudflare.com') return false;
      for (var i = 0; i < CHALLENGE_SELECTORS.length; i++) {
        try {
          if (document.querySelector(CHALLENGE_SELECTORS[i])) return true;
        } catch (_) { /* invalid selector in an exotic document: keep looking */ }
      }
    } catch (_) { /* a guarded document is never "positively" a challenge */ }
    return false;
  }

  // BUG-14: the injector deletes the builder on every successful install, but a
  // paused site, a failed bootstrap or a challenge that lands after the first
  // two checks never runs the injector - so the named, non-native global stayed
  // on `window` for the life of exactly the frames where being invisible
  // matters most. Bound its lifetime: after this delay an UNCONSUMED builder
  // removes itself. The TTL must outlast the async salt read + KDF + the
  // opaque-frame retry window (the last retry fires at 1500 ms), hence 5 s; the
  // injector still deletes it immediately on consumption, making the timer a
  // no-op there.
  var BUILDER_TTL_MS = 5000;

  // Remove the global only if it is still the builder THIS file installed. A
  // page that overwrote the property, or an injector that already consumed it,
  // must not lose its own value to our timer.
  function removeBuilderIfOurs(builder) {
    try {
      var desc = Object.getOwnPropertyDescriptor(globalThis, 'ssBuildWorkerShim');
      if (!desc || desc.value !== builder) return;
      delete (globalThis as any).ssBuildWorkerShim;
    } catch (_) { /* non-configurable: nothing else to do */ }
  }

  // Deferred, and idempotent: the first pass covers the common challenge frame,
  // the second catches a challenge whose markup or platform script lands after
  // the MAIN-world injection. Both passes do nothing outside a challenge frame,
  // so a normal page keeps the global until the injector consumes it. Timers are
  // guarded: a sandboxed realm may have no `setTimeout`, and the builder global
  // deleting itself must never be the reason a realm throws.
  function scheduleChallengeFrameCleanup(builder) {
    var check = function () {
      if (!isChallengeDocument()) return;
      removeBuilderIfOurs(builder);
    };
    try { setTimeout(check, 0); } catch (_) { /* no timer in this realm */ }
    try { setTimeout(check, 300); } catch (_) { /* no timer in this realm */ }
  }

  // Expose the builder AND a wrapping entry point that validates before
  // returning source, so callers cannot accidentally skip the guard. The
  // property is defined non-enumerable: an enumerable global leaks the
  // extension's presence into the worker realm's key list.
  var builder = function (persona) {
    var source = buildWorkerShim(persona);
    validateShim(source);
    return source;
  };
  Object.defineProperty(globalThis, 'ssBuildWorkerShim', {
    value: builder,
    writable: true,
    enumerable: false,
    configurable: true
  });
  scheduleChallengeFrameCleanup(builder);
  try {
    setTimeout(function () { removeBuilderIfOurs(builder); }, BUILDER_TTL_MS);
  } catch (_) { /* no timer in this realm */ }
})();
