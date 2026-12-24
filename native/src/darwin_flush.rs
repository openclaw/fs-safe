use crate::task::NativeTask;
use crate::{NativeResult, into_napi, unix::os_error};
use libc::{F_BARRIERFSYNC, F_FULLFSYNC};
use napi::bindgen_prelude::*;
use napi_derive::napi;
use rustix::io::Errno;

fn flush_with(full: bool, mut call: impl FnMut(i32) -> rustix::io::Result<()>) -> NativeResult<bool> {
    let commands = if full {
        [F_FULLFSYNC, F_BARRIERFSYNC]
    } else {
        [F_BARRIERFSYNC, F_FULLFSYNC]
    };
    for command in commands {
        match call(command) {
            Ok(()) => return Ok(!full || command == F_FULLFSYNC),
            Err(e) if matches!(e, Errno::INVAL | Errno::NOTTY | Errno::NOSYS | Errno::NOTSUP | Errno::OPNOTSUPP) => {}
            Err(e) => return Err(os_error(e, "fsync")),
        }
    }
    call(0).map(|()| false).map_err(|e| os_error(e, "fsync"))
}

fn flush(fd: i32, full: bool) -> NativeResult<bool> {
    flush_with(full, |command| loop {
        // The caller retains the descriptor until settlement. Neither command takes a pointer.
        let result = unsafe {
            if command == 0 { libc::fsync(fd) } else { libc::fcntl(fd, command, 0) }
        };
        if result == 0 {
            return Ok(());
        }
        let error = Errno::from_io_error(&std::io::Error::last_os_error()).unwrap_or(Errno::IO);
        if error != Errno::INTR {
            return Err(error);
        }
    })
}

#[napi(js_name = "flushDarwinSync")]
pub fn flush_sync(env: Env, fd: i32, full: bool) -> Result<bool> {
    into_napi(env, flush(fd, full))
}

#[napi(js_name = "flushDarwin")]
pub fn flush_async(fd: i32, full: bool) -> AsyncTask<NativeTask<bool>> {
    AsyncTask::new(NativeTask::new(move || flush(fd, full)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unsupported_flushes_degrade_per_descriptor_and_report_the_achieved_guarantee() {
        for unsupported in [Errno::INVAL, Errno::NOTTY, Errno::NOSYS, Errno::NOTSUP, Errno::OPNOTSUPP] {
            for full in [false, true] {
                let order = if full { [F_FULLFSYNC, F_BARRIERFSYNC, 0] } else { [F_BARRIERFSYNC, F_FULLFSYNC, 0] };
                for success in 0..=2 {
                    let mut calls = vec![];
                    let achieved = flush_with(full, |cmd| {
                        calls.push(cmd);
                        if cmd == order[success] { Ok(()) } else { Err(unsupported) }
                    }).unwrap();
                    assert_eq!(calls, order[..=success]);
                    assert_eq!(achieved, success == 0 || (!full && success == 1));
                }
            }
        }
    }

    #[test]
    fn real_errors_stop_even_during_fallback() {
        for full in [false, true] {
            for fail_at in 1..=3 {
                let mut count = 0;
                let error = flush_with(full, |_| {
                    count += 1;
                    if count == fail_at { Err(Errno::NOSPC) } else { Err(Errno::NOTSUP) }
                }).unwrap_err();
                assert_eq!(count, fail_at);
                assert_eq!(error.status, "ENOSPC");
            }
        }
    }
}
