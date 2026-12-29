// Trusted, fixed computation in a separate process. Input contains only allowlisted structured values.
// There is no evaluator, project checkout, account, model, file resolver or network client in this worker.
let input = '';
for await (const chunk of process.stdin) {
  input += chunk;
  if (input.length > 16384) process.exit(2);
}
const { action, snapshot, dependencies } = JSON.parse(input);
const contract = dependencies.find((item) => item.user_field);
const client = dependencies.find((item) => item.client_field);
function execute() {
  if (action === 'public_status') return { status: snapshot.status };
  if (action === 'publish_contract') return { api_version: snapshot.api_version, user_field: snapshot.user_field };
  if (action === 'implement_client' && contract) {
    // Exercise the field actually serialized by a client against the approved contract.
    const payload = JSON.parse(JSON.stringify({ [contract.user_field]: 42 }));
    return { api_version: contract.api_version, client_field: Object.keys(payload)[0] };
  }
  if (action === 'verify_contract' && contract && client) {
    const payload = JSON.parse(JSON.stringify({ [client.client_field]: 42 }));
    return {
      api_version: contract.api_version,
      verified:
        contract.api_version === client.api_version &&
        Object.hasOwn(payload, contract.user_field) &&
        payload[contract.user_field] === 42,
    };
  }
  process.exit(2);
}
process.stdout.write(JSON.stringify(execute()));
