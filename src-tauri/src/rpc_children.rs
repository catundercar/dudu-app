use std::collections::HashMap;
use std::io;
use std::process::{ExitStatus, Stdio};
use std::sync::{Arc, Mutex, MutexGuard, Weak};
use std::time::Duration;
use tokio::process::{Child, ChildStdin, ChildStdout, Command};

// Keep the owned process handle available while a request holds its pipe lock.
// All signalling and reaping uses that handle, even if the OS recycles a PID.
pub(crate) struct RpcChild(Arc<Mutex<Child>>);

impl RpcChild {
    fn handle(&self) -> MutexGuard<'_, Child> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub(crate) fn try_wait(&self) -> io::Result<Option<ExitStatus>> {
        self.handle().try_wait()
    }

    fn start_kill(&self) -> io::Result<()> {
        let mut child = self.handle();
        if child.try_wait()?.is_none() {
            child.start_kill()?;
        }
        Ok(())
    }

    pub(crate) async fn wait(&self) -> io::Result<ExitStatus> {
        loop {
            if let Some(status) = self.try_wait()? {
                return Ok(status);
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    pub(crate) async fn kill(&self) -> io::Result<()> {
        self.start_kill()?;
        self.wait().await.map(|_| ())
    }
}

#[derive(Default)]
struct Registry {
    closed: bool,
    children: HashMap<u32, Weak<Mutex<Child>>>,
}

#[derive(Default)]
pub(crate) struct RpcChildren(Mutex<Registry>);

impl RpcChildren {
    pub(crate) fn spawn(
        &self,
        cmd: &mut Command,
    ) -> io::Result<(RpcChild, ChildStdin, ChildStdout)> {
        let mut registry = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if registry.closed {
            return Err(io::Error::other("host is shutting down"));
        }
        let mut child = cmd
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()?;
        let pid = child
            .id()
            .ok_or_else(|| io::Error::other("missing child PID"))?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| io::Error::other("missing child stdin"))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| io::Error::other("missing child stdout"))?;
        let handle = Arc::new(Mutex::new(child));
        registry
            .children
            .retain(|_, child| child.strong_count() != 0);
        registry.children.insert(pid, Arc::downgrade(&handle));
        Ok((RpcChild(handle), stdin, stdout))
    }

    pub(crate) fn terminate(&self) -> Vec<RpcChild> {
        let mut registry = self.0.lock().unwrap_or_else(|e| e.into_inner());
        registry.closed = true;
        let mut children = Vec::new();
        for handle in registry.children.values().filter_map(Weak::upgrade) {
            let child = RpcChild(handle);
            if let Err(error) = child.start_kill() {
                eprintln!("failed to terminate RPC child: {error}");
            }
            children.push(child);
        }
        children
    }
}
