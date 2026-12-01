import { Component } from 'react';
import { OSBrand } from './OSChrome.jsx';

export default class OSBoundary extends Component {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() {
    if (!this.state.failed) return this.props.children;
    return <main className="opentin-os os-loading">
      <aside className="os-loading-sidebar"><OSBrand current={this.props.current} /></aside>
      <section className="os-loading-workspace"><div className="os-loading-content" role="alert">
        <h1>This screen could not be displayed</h1>
        <p>Reload the workspace to try again. Unsaved edits may need to be entered again.</p>
        <button className="os-reconnect" onClick={this.props.onReload || (() => window.location.reload())}>Reload workspace</button>
      </div></section>
    </main>;
  }
}
