import hands_protocol as proto


def make_task():
    return HandsTask(mode=proto.MODE_WRITE, execution="cloud")


def make_ok_task():
    return HandsTask(mode=proto.MODE_WRITE, execution=proto.EXECUTION_REMOTE)


def make_local_task():
    return HandsTask(mode="write", execution="local")
