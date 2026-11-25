// Ink imports react-devtools-core statically but only uses it when DEV is set.
// Bundling the real one costs size and an external import would break the
// bundle, so scripts/build.mjs aliases it to this stub.
export default { initialize() {}, connectToDevTools() {} }
