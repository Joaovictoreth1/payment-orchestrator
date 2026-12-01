import { message } from './dashboard-language.ts';
export function ApiReference({ data }) {
  return <section className="panel records stack">
    <div className="section-header"><div><h2>{data.info.title}</h2><p>{data.info.description} OpenAPI {data.openapi}.</p></div>
      <a className="secondary" href="/api/v1/openapi.json" target="_blank" rel="noreferrer">{message('Open JSON')}</a></div>
    <p>Use <code>Authorization: Bearer sk_test_...</code>{" " + message('on authenticated routes. Never publish your test key.')}</p>
    {Object.entries(data.paths).map(([path, methods]) => <section className="stack" key={path}>
      <h3><code>{path}</code></h3>
      {Object.entries(methods).map(([method, operation]) => <details key={method}>
        <summary><strong>{method.toUpperCase()}</strong> · {operation.summary}</summary>
        <pre tabIndex="0"><code>{JSON.stringify(operation, null, 2)}</code></pre>
      </details>)}
    </section>)}
    <details><summary>{message('Data models')}</summary><pre tabIndex="0"><code>{JSON.stringify(data.components.schemas, null, 2)}</code></pre></details>
  </section>;
}
